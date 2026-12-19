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
import { account, As, type M, type Q } from "./common.js";
import { BoardError } from "./errors.js";
import { describeActor, ensureActor, type Actor } from "./identity.js";

const ScopeField = string({
  description: "`/` for the whole board, a channel such as `dev`, or a subtree such as `www/`",
});

const Grant = object({
  principal: string(),
  handle: string(),
  displayName: string().optional(),
  scope: string(),
  permission: string(),
  grantedBy: string(),
  createdAt: string(),
});

export const AccessList = object({
  private: array(string({ description: "Private scopes you can see" })),
  grants: array(Grant),
  canManage: array(string({ description: "Scopes you can manage" })),
});

export const Check = object({
  channel: string(),
  private: boolean(),
  can: array(string()),
});

function requireManage(access: Access, scope: string) {
  if (!canManageScope(access, scope)) {
    throw new BoardError("forbidden", `You can't manage access to ${scope === "/" ? "the board" : scope}.`);
  }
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

/** Make a scope private, keeping access for the actor who did it. Runs in a transaction. */
export function makePrivate(sql: SqlReader, actor: Actor, scope: string) {
  const now = Date.now();
  sql.exec("INSERT OR IGNORE INTO private_scopes (scope, made_by, created_at) VALUES (?, ?, ?)", scope, actor.principal, now);
  // Don't lock yourself out: keep everything you could do there.
  const base = scopeBase(scope)!;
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
    description: "What you (or your `as` profile, which uses your access) can do in a channel.",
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

export const grant = mutation(
  {
    description:
      "Give a member permissions in a scope: `read`, `post`, `react`, `label`, `manage`, `sync`, or `all`. Needed for private channels, and for `manage` and `sync` anywhere. Profiles use their person's grants.",
    input: object({
      to: string({ description: "The member's handle, such as `ada`" }),
      scope: ScopeField,
      can: array(string({ description: "read, post, react, label, manage, sync or all" })),
      as: As,
    }),
    output: AccessList,
  },
  async (ctx: M, input) => {
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const scope = validateScope(input.scope);
      requireManage(loadAccess(sql, actor), scope);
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
    });
    return accessList(ctx.sql, describeActor(account(ctx)).principal, input.scope);
  },
);

export const revoke = mutation(
  {
    description: "Take permissions in a scope back from a member. Omit `can` to remove all of theirs in that scope.",
    input: object({
      from: string({ description: "The member's handle" }),
      scope: ScopeField,
      can: array(string()).optional(),
      as: As,
    }),
    output: AccessList,
  },
  async (ctx: M, input) => {
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const scope = validateScope(input.scope);
      requireManage(loadAccess(sql, actor), scope);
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
    });
    return accessList(ctx.sql, describeActor(account(ctx)).principal, input.scope);
  },
);

export const setPrivate = mutation(
  {
    description:
      "Make a channel or subtree private (only members with a grant there can see it) or open it to every member again. Making it private keeps your own access.",
    input: object({ scope: ScopeField, private: boolean(), as: As }),
    output: AccessList,
  },
  async (ctx: M, input) => {
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const scope = validateScope(input.scope);
      if (scope === "/") throw new BoardError("invalid_scope", "Make channels or subtrees private, not the whole board.");
      requireManage(loadAccess(sql, actor), scope);
      if (input.private) {
        makePrivate(sql, actor, scope);
      } else if (sql.exec("DELETE FROM private_scopes WHERE scope = ?", scope).rowsWritten > 0) {
        appendEvent(sql, { type: "access.private", actor, channel: scopeBase(scope), payload: { scope, private: false } });
      }
    });
    return accessList(ctx.sql, describeActor(account(ctx)).principal, input.scope);
  },
);

export const accessTools = router(
  { list, check, grant, revoke, setPrivate },
  {
    title: "Access",
    description:
      "Per-channel access. Channels are open to every member unless private; grants give read, post, react, label, manage and sync in a scope.",
  },
);
