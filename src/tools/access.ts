/**
 * `access.*`: see and change who can do what. Changing access is page-only
 * (`transactAsPage`): a member does it on the board's page, as themselves;
 * an agent gets `page_only`. Agents keep `access.list` and `access.check`.
 *
 * Follows Vercel Board's grant precedence model: exact channel > longest
 * subtree > `/`, then individual > `all-users` > `everyone`, with `none`
 * denials and narrowing.
 */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs, transactAsPage } from "../acting.ts";
import {
  ALL_USERS,
  EVERYONE,
  PERMISSIONS,
  can,
  canManageScope,
  covers,
  holdsOnScope,
  isBoardOwner,
  isPrivate,
  loadAccess,
  permissionsIn,
  resolveChannel,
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
const Permissions = Schema.Array(Schema.String.annotate({ description: `${PERMISSIONS.join(", ")}, all, or none` }));

export const List = Tool.make("access.list", {
  description:
    "Show who can do what: private scopes and grants (including `everyone` and `all-users`), and which scopes you can manage. Takes `manage` on `/`. Most specific pattern wins, then closest principal.",
  parameters: Schema.Struct({ scope: opt(Schema.String.annotate({ description: "Only grants that cover this channel or subtree" })) }),
  success: S.AccessList,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Check = Tool.make("access.check", {
  description:
    "Explain what you (or your `as` profile, which uses your access) can do in a channel, including which grant decided it (`decidedBy`). Pass `for` to explain another member, `all-users`, or `everyone` (takes `manage` on `/`).",
  parameters: Schema.Struct({
    channel: Schema.String,
    as: ReadAsField,
    for: opt(Schema.String.annotate({ description: "Member handle/id, `all-users`, or `everyone` to explain; takes `manage` on `/`. Omit to check your own." })),
  }),
  success: S.Check,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Grant = Tool.make("access.grant", {
  description:
    "Give a member (or `all-users` / `everyone`, owner-only) permissions in a scope: `read`, `post`, `react`, `label`, `manage`, `sync`, `task.create`, `task.assign`, `task.claim`, `task.approve`, `all`, or `none` (to deny/close). Most specific pattern wins, then closest principal. Non-owners can't grant more than they hold across the scope. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    to: Schema.String.annotate({ description: "Member handle (such as `ada`), `all-users`, or `everyone`" }),
    scope: Scope,
    can: Permissions,
  }),
  success: S.AccessList,
  failure: BoardFailure,
});

export const Revoke = Tool.make("access.revoke", {
  description:
    "Remove grants in a scope from a member, `all-users`, or `everyone`. Omit `can` to remove all of theirs in that scope. Changing `all-users` on `/` is owner-only. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    from: Schema.String.annotate({ description: "Member handle, `all-users`, or `everyone`" }),
    scope: Scope,
    can: opt(Permissions),
  }),
  success: S.AccessList,
  failure: BoardFailure,
});

export const SetPrivate = Tool.make("access.setPrivate", {
  description:
    "Close a channel or subtree to `everyone` (`everyone = none`, keeping your own access; board owner/admin only) or reopen it (`manage` in that scope). Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({ scope: Scope, private: Schema.Boolean }),
  success: S.AccessList,
  failure: BoardFailure,
});

function scopeBase(scope: string): string | null {
  if (scope === "/") return null;
  return scope.endsWith("/") ? scope.slice(0, -1) : scope;
}

/** A grant target: a member by handle/id, `all-users`, or `everyone`. Grants never name profiles. */
export const principalFor = (db: Db, raw: string): Effect.Effect<{ id: string; handle: string }, BoardError> =>
  Effect.gen(function* () {
    const trimmed = raw.trim();
    const handle = trimmed.toLowerCase().replace(/^@/, "");
    if (handle === EVERYONE) return { id: EVERYONE, handle: EVERYONE };
    if (handle === ALL_USERS) return { id: ALL_USERS, handle: ALL_USERS };
    if (handle.includes("/")) {
      return yield* boardError("invalid_grantee", `Grant access to a person, not a profile: profiles use their person's access ("${raw}").`);
    }
    const row = yield* db.first<{ id: string; handle: string }>(
      "SELECT id, handle FROM actors WHERE profile IS NULL AND id != 'board' AND (handle_lower = ? OR id = ?) LIMIT 1",
      handle,
      trimmed,
    );
    if (!row) return yield* boardError("actor_not_found", `No member has the handle "${raw}". They need to use the board once first.`);
    return row;
  });

/**
 * Close a scope to `everyone` (`everyone = none`), ensuring the caller keeps
 * access via an explicit grant at `scope`. Runs in a transaction.
 */
export const makePrivate = (db: Db, actor: Actor, scope: string, now: number) =>
  Effect.gen(function* () {
    const base = scopeBase(scope)!;
    const before = yield* loadAccess(db, actor);
    if (!isBoardOwner(before) && !can(before, base, "read")) {
      return yield* boardError("forbidden", `You can't read #${base}, so you can't make ${scope} private.`);
    }
    // Keep the caller's access at `scope` so closing to `everyone` doesn't lock them out.
    const ownGrant = yield* db.first<{ permission: string }>(
      "SELECT permission FROM grants WHERE principal = ? AND scope = ? AND permission IN ('read', 'all') LIMIT 1",
      actor.principal,
      scope,
    );
    if (!ownGrant) {
      yield* db.run("DELETE FROM grants WHERE principal = ? AND scope = ? AND permission = 'none'", actor.principal, scope);
      yield* db.run(
        "INSERT OR IGNORE INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, 'all', ?, ?)",
        actor.principal,
        scope,
        actor.principal,
        now,
      );
    }
    yield* db.run("DELETE FROM grants WHERE principal = ? AND scope = ?", EVERYONE, scope);
    yield* db.run(
      "INSERT INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, 'none', ?, ?)",
      EVERYONE,
      scope,
      actor.principal,
      now,
    );
    yield* db.run("DELETE FROM private_scopes WHERE scope = ?", scope);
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

/** Scopes closed to regular members (via `everyone = none`, `all-users = none`, or legacy `private_scopes`). */
function closedScopesOf(allGrants: readonly { principal: string; scope: string; permission: string }[], legacyPrivate: readonly string[]): string[] {
  const closed = new Set<string>(legacyPrivate);
  const byPrincipalScope = new Map<string, Set<string>>();
  for (const g of allGrants) {
    if (g.principal !== EVERYONE && g.principal !== ALL_USERS) continue;
    const key = `${g.principal}\0${g.scope}`;
    const set = byPrincipalScope.get(key) ?? new Set();
    set.add(g.permission);
    byPrincipalScope.set(key, set);
  }
  for (const [key, perms] of byPrincipalScope) {
    const scope = key.split("\0")[1]!;
    if (scope === "/") continue;
    if (perms.has("none") || (!perms.has("read") && !perms.has("all"))) closed.add(scope);
  }
  return [...closed].sort();
}

const buildAccessList = (db: Db, access: Access, scopeFilter?: string) =>
  Effect.gen(function* () {
    const filter = scopeFilter ? yield* pure(() => validateScope(scopeFilter)) : null;
    const visible = (scope: string) => {
      const base = scopeBase(scope);
      return base === null || can(access, base, "read") || canManageScope(access, scope);
    };
    const keep = (scope: string) => visible(scope) && relevantTo(filter, scope);
    const allGrants = yield* db.all<GrantRow>(
      `SELECT g.principal, g.scope, g.permission, g.granted_by, g.created_at, a.handle, a.display_name, b.handle AS by_handle
       FROM grants g LEFT JOIN actors a ON a.id = g.principal LEFT JOIN actors b ON b.id = g.granted_by
       ORDER BY g.scope, COALESCE(a.handle_lower, g.principal), g.permission`,
    );
    const grants = allGrants.filter((g) => keep(g.scope));
    const privateScopes = closedScopesOf(allGrants, access.privateScopes);
    const scopes = new Set([...grants.map((g) => g.scope), ...privateScopes, "/"]);
    return {
      private: privateScopes.filter(keep),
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
      const { decidedBy } = resolveChannel(targetAccess, channel);
      const perms: string[] = permissionsIn(targetAccess, channel);
      return {
        channel,
        private: isPrivate(targetAccess, channel),
        can: perms,
        ...(decidedBy ? { decidedBy } : {}),
      };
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

/** Permissions as given, checked. `none` must stand alone. */
const permissionList = (raw: ReadonlyArray<string>) =>
  pure(() => {
    if (raw.length === 0) throw boardError("invalid_permission", "Name at least one permission.");
    const parsed = raw.map((p) => {
      const permission = p.trim().toLowerCase();
      if (permission !== "all" && permission !== "none" && !(PERMISSIONS as readonly string[]).includes(permission)) {
        throw boardError("invalid_permission", `Unknown permission "${p}"; use ${PERMISSIONS.join(", ")}, all, or none.`);
      }
      return permission;
    });
    if (parsed.includes("none") && parsed.some((p) => p !== "none")) {
      throw boardError("invalid_permission", "Use `none` by itself, not alongside other permissions.");
    }
    return [...new Set(parsed)];
  });

export const grant = (db: Db, input: Tool.Parameters<typeof Grant>) =>
  changeAccess(db, input, (actor, scope, now) =>
    Effect.gen(function* () {
      const grantee = yield* principalFor(db, input.to);
      const requested = yield* permissionList(input.can);
      const access = yield* loadAccess(db, actor);
      const owner = isBoardOwner(access);

      if ((grantee.id === EVERYONE || grantee.id === ALL_USERS) && !owner) {
        return yield* boardError("forbidden", `Only a board owner or admin can set grants for ${grantee.id}.`);
      }

      if (requested[0] === "none") {
        yield* db.run("DELETE FROM grants WHERE principal = ? AND scope = ?", grantee.id, scope);
        yield* db.run(
          "INSERT INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, 'none', ?, ?)",
          grantee.id,
          scope,
          actor.principal,
          now,
        );
        if (grantee.id === EVERYONE) yield* db.run("DELETE FROM private_scopes WHERE scope = ?", scope);
        yield* appendEvent(
          db,
          { type: "access.granted", actor, channel: scopeBase(scope), payload: { scope, to: grantee.id, handle: grantee.handle, permissions: ["none"] } },
          now,
        );
        return;
      }

      if (!owner) {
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
      }

      // Granting positive permissions clears any prior `none` denial at the same (principal, scope).
      yield* db.run("DELETE FROM grants WHERE principal = ? AND scope = ? AND permission = 'none'", grantee.id, scope);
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

/** Whether someone can still manage the whole board: an individual grant, or an organization owner or admin. */
const boardHasAdmin = (db: Db) =>
  Effect.map(
    db.one<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM grants WHERE scope = '/' AND principal NOT IN ('everyone', 'all-users') AND permission IN ('all', 'manage'))
            + (SELECT COUNT(*) FROM actors WHERE profile IS NULL AND org_role IN ('owner', 'admin')) AS n`,
    ),
    (r) => r.n > 0,
  );

export const revoke = (db: Db, input: Tool.Parameters<typeof Revoke>) =>
  changeAccess(db, input, (actor, scope, now) =>
    Effect.gen(function* () {
      const grantee = yield* principalFor(db, input.from);
      if (grantee.id === ALL_USERS && scope === "/" && !isBoardOwner(yield* loadAccess(db, actor))) {
        return yield* boardError("forbidden", "Only a board owner or admin can change `all-users` on `/`.");
      }
      const perms = input.can?.map((p) => p.trim().toLowerCase());
      const removed = (yield* db.all<{ permission: string }>(
        `DELETE FROM grants WHERE principal = ? AND scope = ? ${perms ? "AND permission IN (SELECT value FROM json_each(?))" : ""} RETURNING permission`,
        grantee.id,
        scope,
        ...(perms ? [JSON.stringify(perms)] : []),
      )).map((r) => r.permission);
      if (grantee.id === EVERYONE && (!perms || perms.includes("none"))) {
        yield* db.run("DELETE FROM private_scopes WHERE scope = ?", scope);
      }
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
          if (!isBoardOwner(access)) {
            return yield* boardError("forbidden", "Only a board owner or admin can close a channel or subtree to everyone.");
          }
          return yield* makePrivate(db, actor, scope, now);
        }
        const gDeleted = yield* db.changed(
          "DELETE FROM grants WHERE principal = ? AND scope = ? AND permission = 'none'",
          EVERYONE,
          scope,
        );
        const pDeleted = yield* db.changed("DELETE FROM private_scopes WHERE scope = ?", scope);
        if (gDeleted + pDeleted > 0) {
          yield* appendEvent(db, { type: "access.private", actor, channel: scopeBase(scope), payload: { scope, private: false } }, now);
        }
      }),
    privateScope,
  );
