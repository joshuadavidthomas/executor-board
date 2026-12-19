import type { SqlReader } from "apps";
import { validateChannel } from "./board.js";
import { BoardError } from "./errors.js";
import type { Actor } from "./identity.js";

/**
 * Per-channel access. Every member can read, post, react and label in a
 * channel no private scope covers. In a private channel each of those needs a
 * grant whose scope covers it. `manage` (grant, revoke, change privacy) and
 * `sync` (link to GitHub) always need a grant. A profile uses its principal's
 * grants.
 */
export const PERMISSIONS = ["read", "post", "react", "label", "manage", "sync"] as const;
export type Permission = (typeof PERMISSIONS)[number];
const MEMBER_DEFAULTS: readonly Permission[] = ["read", "post", "react", "label"];

/** "/" for the whole board, "dev" for one channel, "www/" for a subtree. */
export function validateScope(raw: string): string {
  const scope = raw.trim();
  if (scope === "" || scope === "/") return "/";
  if (scope.endsWith("/")) return `${validateChannel(scope.slice(0, -1))}/`;
  return validateChannel(scope);
}

export function covers(scope: string, channel: string): boolean {
  if (scope === "/") return true;
  if (scope.endsWith("/")) {
    const base = scope.slice(0, -1);
    return channel === base || channel.startsWith(scope);
  }
  return scope === channel;
}

export function principalOf(actorId: string): string {
  const plus = actorId.indexOf("+");
  return plus === -1 ? actorId : actorId.slice(0, plus);
}

export type Access = {
  principal: string;
  privateScopes: string[];
  grants: { scope: string; permission: string }[];
};

export function loadAccess(sql: SqlReader, actorOrPrincipal: Actor | string): Access {
  const principal = typeof actorOrPrincipal === "string" ? principalOf(actorOrPrincipal) : actorOrPrincipal.principal;
  return {
    principal,
    privateScopes: sql.exec<{ scope: string }>("SELECT scope FROM private_scopes").toArray().map((r) => r.scope),
    grants: sql
      .exec<{ scope: string; permission: string }>("SELECT scope, permission FROM grants WHERE principal = ?", principal)
      .toArray(),
  };
}

export function isPrivate(access: Pick<Access, "privateScopes">, channel: string): boolean {
  return access.privateScopes.some((scope) => covers(scope, channel));
}

export function can(access: Access, channel: string, permission: Permission): boolean {
  // The board itself (lease sweeps) acts everywhere.
  if (access.principal === "board") return true;
  const granted = access.grants.some(
    (g) => (g.permission === permission || g.permission === "all") && covers(g.scope, channel),
  );
  if (granted) return true;
  return MEMBER_DEFAULTS.includes(permission) && !isPrivate(access, channel);
}

export function permissionsIn(access: Access, channel: string): Permission[] {
  return PERMISSIONS.filter((p) => can(access, channel, p));
}

/** Throw `forbidden` unless the actor may do this in the channel. */
export function requireAccess(sql: SqlReader, actor: Actor, channel: string, permission: Permission, access = loadAccess(sql, actor)) {
  if (!can(access, channel, permission)) {
    throw new BoardError(
      "forbidden",
      permission === "read"
        ? `You can't read #${channel}; it is private. Ask someone who manages it for access.`
        : `You can't ${permission} in #${channel}. Ask someone who manages it for access.`,
    );
  }
  return access;
}

/** Scopes are managed by whoever has `manage` on the scope's base, or on everything above it. */
export function canManageScope(access: Access, scope: string): boolean {
  if (access.principal === "board") return true;
  if (scope === "/") return access.grants.some((g) => g.scope === "/" && (g.permission === "manage" || g.permission === "all"));
  const base = scope.endsWith("/") ? scope.slice(0, -1) : scope;
  return access.grants.some(
    (g) =>
      (g.permission === "manage" || g.permission === "all") &&
      covers(g.scope, base) &&
      // A grant on "dev" doesn't manage the subtree "dev/".
      (!scope.endsWith("/") || g.scope === "/" || g.scope.endsWith("/")),
  );
}

/** Every known channel the actor can't read, for `NOT IN` filters. */
export function hiddenChannels(sql: SqlReader, access: Access): string[] {
  if (access.privateScopes.length === 0) return [];
  return sql
    .exec<{ path: string }>("SELECT path FROM channels")
    .toArray()
    .map((c) => c.path)
    .filter((path) => !can(access, path, "read"));
}

/** SQL that keeps rows whose channel column the actor can read. */
export function readableClause(column: string, hidden: string[]): { sql: string; bindings: string[] } {
  if (hidden.length === 0) return { sql: "1", bindings: [] };
  return { sql: `(${column} IS NULL OR ${column} NOT IN (SELECT value FROM json_each(?)))`, bindings: [JSON.stringify(hidden)] };
}

/** Make the first member to write the board's administrator. Runs in a transaction. */
export function ensureAdmin(sql: SqlReader, principal: string) {
  sql.exec(
    `INSERT INTO grants (principal, scope, permission, granted_by, created_at)
     SELECT ?, '/', 'all', 'board', ? WHERE NOT EXISTS (SELECT 1 FROM grants WHERE scope = '/' AND permission IN ('all', 'manage'))`,
    principal,
    Date.now(),
  );
}
