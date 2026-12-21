/**
 * `access.*`: see and change who can do what. Changing access is page-only
 * (`transactAsPage`): a member does it on the board's page, as themselves;
 * an agent gets `page_only`. Agents keep `access.list` and `access.check`.
 */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs, transactAsPage } from "../acting.ts";
import {
  PERMISSIONS,
  can,
  canManageScope,
  covers,
  holdsOnScope,
  isBoardOwner,
  isPrivate,
  loadAccess,
  permissionsIn,
  validateScope,
  type Access,
  type Permission,
} from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure, type BoardError } from "../errors.ts";
import type { Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import * as S from "../shapes.ts";
import { validateChannel } from "../validate.ts";

const opt = Schema.optionalKey;
const Scope = Schema.String.annotate({ description: "`/` for the whole board, a channel such as `dev`, or a subtree such as `www/`" });
const Permissions = Schema.Array(Schema.String.annotate({ description: `${PERMISSIONS.join(", ")} or all` }));

export const List = Tool.make("access.list", {
  description:
    "Show who can do what: private scopes and grants, and which scopes you can manage. Takes `manage` on `/`. Channels are open to every member unless a private scope covers them.",
  parameters: Schema.Struct({ scope: opt(Schema.String.annotate({ description: "Only grants that cover this channel or subtree" })) }),
  success: S.AccessList,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Check = Tool.make("access.check", {
  description:
    "What you (or your `as` profile, which uses your access) can do in a channel, including the task permissions. Pass `for` to explain another member's access (takes `manage` on `/`).",
  parameters: Schema.Struct({
    channel: Schema.String,
    as: ReadAsField,
    for: opt(Schema.String.annotate({ description: "Member handle or id to explain; takes `manage` on `/`. Omit to check your own." })),
  }),
  success: S.Check,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Grant = Tool.make("access.grant", {
  description:
    "Give a member permissions in a scope: `read`, `post`, `react`, `label`, `manage`, `sync`, `task.create`, `task.assign`, `task.claim`, `task.approve`, or `all`. Needed for private channels, and for `manage`, `sync` and the task permissions anywhere (whoever created a channel has the task permissions there). Profiles use their person's grants. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    to: Schema.String.annotate({ description: "The member's handle, such as `ada`" }),
    scope: Scope,
    can: Permissions,
  }),
  success: S.AccessList,
  failure: BoardFailure,
});

export const Revoke = Tool.make("access.revoke", {
  description: "Take permissions in a scope back from a member. Omit `can` to remove all of theirs in that scope. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    from: Schema.String.annotate({ description: "The member's handle" }),
    scope: Scope,
    can: opt(Permissions),
  }),
  success: S.AccessList,
  failure: BoardFailure,
});

export const SetPrivate = Tool.make("access.setPrivate", {
  description:
    "Make a channel or subtree private (only members with a grant there can see it) or open it to every member again. Making it private keeps your own access. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({ scope: Scope, private: Schema.Boolean }),
  success: S.AccessList,
  failure: BoardFailure,
});

function scopeBase(scope: string): string | null {
  if (scope === "/") return null;
  return scope.endsWith("/") ? scope.slice(0, -1) : scope;
}

/** A member by handle or id. Grants name people, not their profiles. */
const principalFor = (db: Db, raw: string): Effect.Effect<{ id: string; handle: string }, BoardError> =>
  Effect.gen(function* () {
    const handle = raw.trim().toLowerCase().replace(/^@/, "");
    if (handle.includes("/")) {
      return yield* boardError("invalid_grantee", `Grant access to a person, not a profile: profiles use their person's access ("${raw}").`);
    }
    const row = yield* db.first<{ id: string; handle: string }>(
      "SELECT id, handle FROM actors WHERE profile IS NULL AND id != 'board' AND (handle_lower = ? OR id = ?) LIMIT 1",
      handle,
      raw.trim(),
    );
    if (!row) return yield* boardError("actor_not_found", `No member has the handle "${raw}". They need to use the board once first.`);
    return row;
  });

/**
 * Make a scope private, keeping access for the actor who did it. Only someone
 * who can read the scope's base can make it private, so this never hands
 * access to a scope you couldn't read. Runs in a transaction.
 */
export const makePrivate = (db: Db, actor: Actor, scope: string, now: number) =>
  Effect.gen(function* () {
    const base = scopeBase(scope)!;
    if (!can(yield* loadAccess(db, actor), base, "read")) {
      return yield* boardError("forbidden", `You can't read #${base}, so you can't make ${scope} private.`);
    }
    yield* db.run("INSERT OR IGNORE INTO private_scopes (scope, made_by, created_at) VALUES (?, ?, ?)", scope, actor.principal, now);
    // Don't lock yourself out: keep the access you had.
    if (!can(yield* loadAccess(db, actor), base, "read")) {
      yield* db.run(
        "INSERT OR IGNORE INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, 'all', ?, ?)",
        actor.principal,
        scope,
        actor.principal,
        now,
      );
    }
    yield* appendEvent(db, { type: "access.private", actor, channel: base, payload: { scope, private: true } }, now);
  });

type GrantRow = {
  principal: string;
  scope: string;
  permission: string;
  granted_by: string;
  created_at: number;
  handle: string | null;
  display_name: string | null;
  by_handle: string | null;
};

const grantOut = (g: GrantRow) => ({
  principal: g.principal,
  handle: g.handle ?? g.principal,
  ...(g.display_name ? { displayName: g.display_name } : {}),
  scope: g.scope,
  permission: g.permission,
  grantedBy: g.by_handle ?? g.granted_by,
  createdAt: new Date(g.created_at).toISOString(),
});

/** Whether a scope is about the filter: covers its base, or sits under a subtree filter. */
function relevantTo(filter: string | null, scope: string): boolean {
  if (filter === null) return true;
  const base = scopeBase(filter);
  return base === null ? true : covers(scope, base) || (filter.endsWith("/") && covers(filter, scopeBase(scope) ?? ""));
}

const buildAccessList = (db: Db, access: Access, scopeFilter?: string) =>
  Effect.gen(function* () {
    const filter = scopeFilter ? yield* pure(() => validateScope(scopeFilter)) : null;
    const visible = (scope: string) => {
      const base = scopeBase(scope);
      return base === null || can(access, base, "read") || canManageScope(access, scope);
    };
    const keep = (scope: string) => visible(scope) && relevantTo(filter, scope);
    const grants = (yield* db.all<GrantRow>(
      `SELECT g.principal, g.scope, g.permission, g.granted_by, g.created_at, a.handle, a.display_name, b.handle AS by_handle
       FROM grants g LEFT JOIN actors a ON a.id = g.principal LEFT JOIN actors b ON b.id = g.granted_by
       ORDER BY g.scope, a.handle_lower, g.permission`,
    )).filter((g) => keep(g.scope));
    const scopes = new Set([...grants.map((g) => g.scope), ...access.privateScopes, "/"]);
    return {
      private: access.privateScopes.filter(keep),
      grants: grants.map(grantOut),
      canManage: [...scopes].filter((s) => canManageScope(access, s)),
    };
  });

const accessList = (db: Db, actor: Actor, scopeFilter?: string) =>
  Effect.flatMap(loadAccess(db, actor), (access) => buildAccessList(db, access, scopeFilter));

export const list = (db: Db, input: Tool.Parameters<typeof List>) =>
  readAs(db, {}, (actor) =>
    Effect.gen(function* () {
      const access = yield* loadAccess(db, actor);
      if (!canManageScope(access, "/")) {
        return yield* boardError("forbidden", "Listing the board's grants takes `manage` on `/`.");
      }
      return yield* buildAccessList(db, access, input.scope);
    }),
  );

export const check = (db: Db, input: Tool.Parameters<typeof Check>) =>
  readAs(db, input, (actor) =>
    Effect.gen(function* () {
      const channel = yield* pure(() => validateChannel(input.channel));
      let targetAccess = yield* loadAccess(db, actor);
      if (input.for !== undefined) {
        if (!canManageScope(targetAccess, "/")) {
          return yield* boardError("forbidden", "Checking someone else's access takes `manage` on `/`.");
        }
        const target = yield* principalFor(db, input.for);
        targetAccess = yield* loadAccess(db, target.id);
      }
      const perms: string[] = permissionsIn(targetAccess, channel);
      // Changing privacy or grants is decided per scope; report the channel's own.
      if (!perms.includes("manage") && canManageScope(targetAccess, channel)) perms.push("manage");
      return { channel, private: isPrivate(targetAccess, channel), can: perms };
    }),
  );

/**
 * Change access in a scope you manage, in one transaction, then list the
 * scope's grants. `validate` checks the scope before your permission.
 */
const changeAccess = <E>(
  db: Db,
  input: { scope: string },
  work: (actor: Actor, scope: string, now: number) => Effect.Effect<void, E>,
  validate: (scope: string) => string = validateScope,
) =>
  transactAsPage(db, "change access", (actor, now) =>
    Effect.gen(function* () {
      const scope = yield* pure(() => validate(input.scope));
      if (!canManageScope(yield* loadAccess(db, actor), scope)) {
        return yield* boardError("forbidden", `You can't manage access to ${scope === "/" ? "the board" : scope}.`);
      }
      yield* work(actor, scope, now);
      return yield* accessList(db, actor, input.scope);
    }),
  );

/** Permissions as given, checked. */
const permissionList = (raw: ReadonlyArray<string>) =>
  pure(() => {
    if (raw.length === 0) throw boardError("invalid_permission", "Name at least one permission.");
    return raw.map((p) => {
      const permission = p.trim().toLowerCase();
      if (permission !== "all" && !(PERMISSIONS as readonly string[]).includes(permission)) {
        throw boardError("invalid_permission", `Unknown permission "${p}"; use ${PERMISSIONS.join(", ")} or all.`);
      }
      return permission;
    });
  });

export const grant = (db: Db, input: Tool.Parameters<typeof Grant>) =>
  changeAccess(db, input, (actor, scope, now) =>
    Effect.gen(function* () {
      const grantee = yield* principalFor(db, input.to);
      const requested = yield* permissionList(input.can);
      const access = yield* loadAccess(db, actor);
      const missing: string[] = [];
      for (const p of requested) {
        if (p === "all") {
          const lacks = PERMISSIONS.filter((perm) => !holdsOnScope(access, scope, perm));
          if (lacks.length > 0) missing.push(`all (missing ${lacks.join(", ")})`);
        } else if (!holdsOnScope(access, scope, p as Permission)) {
          missing.push(p);
        }
      }
      if (missing.length > 0) {
        const where = scope === "/" ? "the board" : scope;
        return yield* boardError(
          "forbidden",
          `You can't grant ${missing.join(", ")} on ${where} because you don't hold that across the whole scope.`,
        );
      }
      const added: string[] = [];
      for (const permission of requested) {
        const wrote = yield* db.changed(
          "INSERT OR IGNORE INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, ?, ?, ?)",
          grantee.id,
          scope,
          permission,
          actor.principal,
          now,
        );
        if (wrote > 0) added.push(permission);
      }
      if (added.length === 0) return;
      yield* appendEvent(
        db,
        { type: "access.granted", actor, channel: scopeBase(scope), payload: { scope, to: grantee.id, handle: grantee.handle, permissions: added } },
        now,
      );
    }),
  );

/** Whether someone can still manage the whole board: a grant, or an organization owner or admin. */
const boardHasAdmin = (db: Db) =>
  Effect.map(
    db.one<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM grants WHERE scope = '/' AND permission IN ('all', 'manage'))
            + (SELECT COUNT(*) FROM actors WHERE profile IS NULL AND org_role IN ('owner', 'admin')) AS n`,
    ),
    (r) => r.n > 0,
  );

export const revoke = (db: Db, input: Tool.Parameters<typeof Revoke>) =>
  changeAccess(db, input, (actor, scope, now) =>
    Effect.gen(function* () {
      const grantee = yield* principalFor(db, input.from);
      const perms = input.can?.map((p) => p.trim().toLowerCase());
      const removed = (yield* db.all<{ permission: string }>(
        `DELETE FROM grants WHERE principal = ? AND scope = ? ${perms ? "AND permission IN (SELECT value FROM json_each(?))" : ""} RETURNING permission`,
        grantee.id,
        scope,
        ...(perms ? [JSON.stringify(perms)] : []),
      )).map((r) => r.permission);
      if (!(yield* boardHasAdmin(db))) {
        return yield* boardError("last_admin", "The board needs someone who can manage it; grant another member first.");
      }
      if (removed.length === 0) return;
      yield* appendEvent(
        db,
        { type: "access.revoked", actor, channel: scopeBase(scope), payload: { scope, from: grantee.id, handle: grantee.handle, permissions: removed } },
        now,
      );
    }),
  );

/** A scope that can be made private: anything but the whole board. */
function privateScope(raw: string): string {
  const scope = validateScope(raw);
  if (scope === "/") throw boardError("invalid_scope", "Make channels or subtrees private, not the whole board.");
  return scope;
}

export const setPrivate = (db: Db, input: Tool.Parameters<typeof SetPrivate>) =>
  changeAccess(
    db,
    input,
    (actor, scope, now) =>
      Effect.gen(function* () {
        if (input.private) {
          const access = yield* loadAccess(db, actor);
          if (!isBoardOwner(access) || !canManageScope(access, "/")) {
            return yield* boardError("forbidden", "Only a board owner or admin can close a channel or subtree to everyone.");
          }
          return yield* makePrivate(db, actor, scope, now);
        }
        if ((yield* db.changed("DELETE FROM private_scopes WHERE scope = ?", scope)) > 0) {
          yield* appendEvent(db, { type: "access.private", actor, channel: scopeBase(scope), payload: { scope, private: false } }, now);
        }
      }),
    privateScope,
  );
