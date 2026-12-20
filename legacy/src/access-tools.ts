import { array, boolean, mutation, object, query, router, string, type SqlReader } from "apps";
import {
  PERMISSIONS,
  can,
  canManageScope,
  covers,
  isPrivate,
  loadAccess,
  permissionsIn,
  validateScope,
  type Access,
} from "./access.js";
import { appendEvent, validateChannel } from "./board.js";
import { account, As, transactAs, type M, type Q } from "./common.js";
import { AccessList, Check } from "./schema.js";
import { BoardError } from "./errors.js";
import { describeActor, type Actor } from "./identity.js";

const ScopeField = string({
  description: "`/` for the whole board, a channel such as `dev`, or a subtree such as `www/`",
});

function requireManage(access: Access, scope: string) {
  if (!canManageScope(access, scope)) {
    throw new BoardError("forbidden", `You can't manage access to ${scope === "/" ? "the board" : scope}.`);
  }
}

/**
 * Set a policy (risk, approval) on a scope as the caller, in one transaction:
 * `forbidden` unless they may manage the scope.
 */
export function configureScope<T>(ctx: M, input: { scope: string; as?: string | undefined }, policy: string, work: (sql: SqlReader, actor: Actor, scope: string) => T): T {
  return transactAs(ctx, input.as, (sql, actor) => {
    const scope = validateScope(input.scope);
    if (!canManageScope(loadAccess(sql, actor), scope)) {
      throw new BoardError("forbidden", `You can't manage ${scope === "/" ? "the board" : scope}; setting ${policy} takes \`manage\` there.`);
    }
    return work(sql, actor, scope);
  });
}

function scopeBase(scope: string): string | null {
  if (scope === "/") return null;
  return scope.endsWith("/") ? scope.slice(0, -1) : scope;
}

/** A principal by handle. Grants name people, not their profiles. */
function principalFor(sql: SqlReader, raw: string): { id: string; handle: string } {
  const handle = raw.trim().toLowerCase().replace(/^@/, "");
  if (handle.includes("/") && !handle.startsWith("executor:")) {
    throw new BoardError("invalid_grantee", `Grant access to a person, not a profile: profiles use their person's access ("${raw}").`);
  }
  const row = sql
    .exec<{ id: string; handle: string }>(
      "SELECT id, handle FROM actors WHERE profile IS NULL AND id != 'board' AND (handle_lower = ? OR id = ?) LIMIT 1",
      handle,
      raw.trim(),
    )
    .toArray()[0];
  if (!row) throw new BoardError("actor_not_found", `No member has the handle "${raw}". They need to use the board once first.`);
  return row;
}

/**
 * Make a scope private, keeping access for the actor who did it. Runs in a
 * transaction. Only someone who can read the scope's base can make it
 * private, so this never hands access to a scope you couldn't read.
 */
export function makePrivate(sql: SqlReader, actor: Actor, scope: string) {
  const now = Date.now();
  const base = scopeBase(scope)!;
  if (!can(loadAccess(sql, actor), base, "read")) {
    throw new BoardError("forbidden", `You can't read #${base}, so you can't make ${scope} private.`);
  }
  sql.exec("INSERT OR IGNORE INTO private_scopes (scope, made_by, created_at) VALUES (?, ?, ?)", scope, actor.principal, now);
  // Don't lock yourself out: keep the access you had.
  if (!can(loadAccess(sql, actor), base, "read")) {
    sql.exec(
      "INSERT OR IGNORE INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, 'all', ?, ?)",
      actor.principal,
      scope,
      actor.principal,
      now,
    );
  }
  appendEvent(sql, { type: "access.private", actor, channel: scopeBase(scope), payload: { scope, private: true } });
}

function accessList(sql: SqlReader, principal: string, scopeFilter?: string) {
    const access = loadAccess(sql, principal);
    const filter = scopeFilter ? validateScope(scopeFilter) : null;
    const visible = (scope: string) => {
      const base = scopeBase(scope);
      return base === null || can(access, base, "read") || canManageScope(access, scope);
    };
    const relevant = (scope: string) => {
      if (filter === null) return true;
      const base = scopeBase(filter);
      return base === null ? true : covers(scope, base) || (filter.endsWith("/") && covers(filter, scopeBase(scope) ?? ""));
    };
    const grants = sql
      .exec<{
        principal: string;
        scope: string;
        permission: string;
        granted_by: string;
        created_at: number;
        handle: string | null;
        display_name: string | null;
        by_handle: string | null;
      }>(
        `SELECT g.principal, g.scope, g.permission, g.granted_by, g.created_at, a.handle, a.display_name, b.handle AS by_handle
         FROM grants g LEFT JOIN actors a ON a.id = g.principal LEFT JOIN actors b ON b.id = g.granted_by
         ORDER BY g.scope, a.handle_lower, g.permission`,
      )
      .toArray()
      .filter((g) => visible(g.scope) && relevant(g.scope));
    const scopes = new Set([...grants.map((g) => g.scope), ...access.privateScopes]);
    return {
      private: access.privateScopes.filter((s) => visible(s) && relevant(s)),
      grants: grants.map((g) => ({
        principal: g.principal,
        handle: g.handle ?? g.principal,
        ...(g.display_name ? { displayName: g.display_name } : {}),
        scope: g.scope,
        permission: g.permission,
        grantedBy: g.by_handle ?? g.granted_by,
        createdAt: new Date(g.created_at).toISOString(),
      })),
      canManage: [...scopes, "/"].filter((s, i, all) => all.indexOf(s) === i && canManageScope(access, s)),
    };
}

export const list = query(
  {
    description:
      "Show who can do what: private scopes and grants on scopes you can see, and which scopes you can manage. Channels are open to every member unless a private scope covers them.",
    input: object({ scope: string({ description: "Only grants that cover this channel or subtree" }).optional() }),
    output: AccessList,
  },
  async (ctx: Q, input) => accessList(ctx.sql, describeActor(account(ctx)).principal, input.scope),
);

export const check = query(
  {
    description: "What you (or your `as` profile, which uses your access) can do in a channel, including the task permissions.",
    input: object({ channel: string(), as: As }),
    output: Check,
  },
  async (ctx: Q, input) => {
    const channel = validateChannel(input.channel);
    const access = loadAccess(ctx.sql, describeActor(account(ctx), input.as));
    const perms: string[] = permissionsIn(access, channel);
    // Changing privacy or grants is decided per scope; report the channel's own.
    if (!perms.includes("manage") && canManageScope(access, channel)) perms.push("manage");
    return { channel, private: isPrivate(access, channel), can: perms };
  },
);

/**
 * Change access in a scope you manage, inside one transaction, then list the
 * scope's grants. `validate` checks the scope before your permission.
 */
function changeAccess(
  ctx: M,
  input: { scope: string; as?: string },
  work: (sql: SqlReader, actor: Actor, scope: string) => void,
  validate: (scope: string) => string = validateScope,
) {
  transactAs(ctx, input.as, (sql, actor) => {
    const scope = validate(input.scope);
    requireManage(loadAccess(sql, actor), scope);
    work(sql, actor, scope);
  });
  return accessList(ctx.sql, describeActor(account(ctx)).principal, input.scope);
}

/** A scope that can be made private: anything but the whole board. */
function privateScope(raw: string): string {
  const scope = validateScope(raw);
  if (scope === "/") throw new BoardError("invalid_scope", "Make channels or subtrees private, not the whole board.");
  return scope;
}

export const grant = mutation(
  {
    description:
      "Give a member permissions in a scope: `read`, `post`, `react`, `label`, `manage`, `sync`, `task.create`, `task.assign`, `task.claim`, `task.approve`, or `all`. Needed for private channels, and for `manage`, `sync` and the task permissions anywhere (whoever created a channel has the task permissions there). Profiles use their person's grants.",
    input: object({
      to: string({ description: "The member's handle, such as `ada`" }),
      scope: ScopeField,
      can: array(string({ description: `${PERMISSIONS.join(", ")} or all` })),
      as: As,
    }),
    output: AccessList,
  },
  async (ctx: M, input) =>
    changeAccess(ctx, input, (sql, actor, scope) => {
      const grantee = principalFor(sql, input.to);
      if (input.can.length === 0) throw new BoardError("invalid_permission", "Name at least one permission.");
      const now = Date.now();
      const added: string[] = [];
      for (const raw of input.can) {
        const permission = raw.trim().toLowerCase();
        if (permission !== "all" && !(PERMISSIONS as readonly string[]).includes(permission)) {
          throw new BoardError("invalid_permission", `Unknown permission "${raw}"; use ${PERMISSIONS.join(", ")} or all.`);
        }
        const wrote = sql.exec(
          "INSERT OR IGNORE INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, ?, ?, ?, ?)",
          grantee.id,
          scope,
          permission,
          actor.principal,
          now,
        ).rowsWritten;
        if (wrote > 0) added.push(permission);
      }
      if (added.length) {
        appendEvent(sql, {
          type: "access.granted",
          actor,
          channel: scopeBase(scope),
          payload: { scope, to: grantee.id, handle: grantee.handle, permissions: added },
        });
      }
    }),
);

export const revoke = mutation(
  {
    description: "Take permissions in a scope back from a member. Omit `can` to remove all of theirs in that scope.",
    input: object({
      from: string({ description: "The member's handle" }),
      scope: ScopeField,
      can: array(string({ description: `${PERMISSIONS.join(", ")} or all` })).optional(),
      as: As,
    }),
    output: AccessList,
  },
  async (ctx: M, input) =>
    changeAccess(ctx, input, (sql, actor, scope) => {
      const grantee = principalFor(sql, input.from);
      const perms = input.can?.map((p) => p.trim().toLowerCase());
      const removed = sql
        .exec<{ permission: string }>(
          `DELETE FROM grants WHERE principal = ? AND scope = ? ${perms ? "AND permission IN (SELECT value FROM json_each(?))" : ""} RETURNING permission`,
          grantee.id,
          scope,
          ...(perms ? [JSON.stringify(perms)] : []),
        )
        .toArray()
        .map((r) => r.permission);
      const admins = sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM grants WHERE scope = '/' AND permission IN ('all', 'manage')")
        .one().n;
      if (admins === 0) throw new BoardError("last_admin", "The board needs someone who can manage it; grant another member first.");
      if (removed.length) {
        appendEvent(sql, {
          type: "access.revoked",
          actor,
          channel: scopeBase(scope),
          payload: { scope, from: grantee.id, handle: grantee.handle, permissions: removed },
        });
      }
    }),
);

export const setPrivate = mutation(
  {
    description:
      "Make a channel or subtree private (only members with a grant there can see it) or open it to every member again. Making it private keeps your own access.",
    input: object({ scope: ScopeField, private: boolean(), as: As }),
    output: AccessList,
  },
  async (ctx: M, input) =>
    changeAccess(
      ctx,
      input,
      (sql, actor, scope) => {
        if (input.private) {
          makePrivate(sql, actor, scope);
        } else if (sql.exec("DELETE FROM private_scopes WHERE scope = ?", scope).rowsWritten > 0) {
          appendEvent(sql, { type: "access.private", actor, channel: scopeBase(scope), payload: { scope, private: false } });
        }
      },
      privateScope,
    ),
);

export const accessTools = router(
  { list, check, grant, revoke, setPrivate },
  {
    title: "Access",
    description:
      "Per-channel access. Channels are open to every member unless private; grants give read, post, react, label, manage, sync and the task permissions (task.create, task.assign, task.claim, task.approve) in a scope.",
  },
);
