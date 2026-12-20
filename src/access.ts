import type { SqlReader } from "apps";
import { validateChannel } from "./board.js";
import { BoardError } from "./errors.js";
import type { Actor } from "./identity.js";
import { requireExecutable } from "./approval.js";

/**
 * Per-channel access. Every member can read, post, react and label in a
 * channel no private scope covers. In a private channel each of those needs a
 * grant whose scope covers it. `manage` (grant, revoke, change privacy),
 * `sync` (link to GitHub) and the task permissions always need a grant, except
 * that whoever created a channel holds the task permissions there. A profile
 * uses its principal's grants.
 *
 * Task permissions keep posting apart from making and taking work, because a
 * task's text is instructions to whoever claims it:
 *   task.create   make a task, a plan, or a task of an existing thread
 *   task.assign   keep a task for a profile (`for`, `tasks.assign`)
 *   task.claim    claim tasks (with `read`) and keep working them
 *   task.approve  approve a task's current revision, or revoke an approval (approval.ts)
 */
export const TASK_PERMISSIONS = ["task.create", "task.assign", "task.claim", "task.approve"] as const;
export const PERMISSIONS = ["read", "post", "react", "label", "manage", "sync", ...TASK_PERMISSIONS] as const;
export type Permission = (typeof PERMISSIONS)[number];
const MEMBER_DEFAULTS: readonly Permission[] = ["read", "post", "react", "label"];

/** "/" for the whole board, "dev" for one channel, "www/" for a subtree. */
export function validateScope(raw: string): string {
  const scope = raw.trim();
  if (scope === "" || scope === "/") return "/";
  if (scope.endsWith("/")) return `${validateChannel(scope.slice(0, -1))}/`;
  return validateChannel(scope);
}

/** Whether a policy on `policy` applies to `target`, a channel or a scope such as `www/`. */
export function policyCovers(policy: string, target: string): boolean {
  if (policy === "/" || policy === target) return true;
  if (!policy.endsWith("/")) return false;
  const base = target.endsWith("/") ? target.slice(0, -1) : target;
  return covers(policy, base);
}

/**
 * The most specific of per-scope policy rows covering a channel or scope:
 * exact, then the longest subtree, then "/". Risk and approval policies both
 * pick their row this way.
 */
export function mostSpecificScope<R extends { scope: string }>(rows: readonly R[], target: string): R | undefined {
  return rows
    .filter((r) => policyCovers(r.scope, target))
    .sort((a, b) => Number(b.scope === target) - Number(a.scope === target) || b.scope.length - a.scope.length)[0];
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
    grants: [
      ...sql
        .exec<{ scope: string; permission: string }>("SELECT scope, permission FROM grants WHERE principal = ?", principal)
        .toArray(),
      ...creatorGrants(sql, principal),
    ],
  };
}

/**
 * The task permissions a principal holds in each channel it, or one of its
 * profiles, created. Derived from `channels.created_by`, so they cover
 * channels made before task permissions existed, and aren't listed as grants.
 */
function creatorGrants(sql: SqlReader, principal: string): { scope: string; permission: string }[] {
  return sql
    .exec<{ path: string }>(
      "SELECT path FROM channels WHERE created_by = ? OR substr(created_by, 1, length(?) + 1) = ? || '+'",
      principal,
      principal,
      principal,
    )
    .toArray()
    .flatMap((c) => TASK_PERMISSIONS.map((permission) => ({ scope: c.path, permission })));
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

/** Whether the actor may claim tasks in the channel, and keep working one it holds: `read` and `task.claim`. */
export function canClaimIn(access: Access, channel: string): boolean {
  return can(access, channel, "read") && can(access, channel, "task.claim");
}

/**
 * Throw unless the actor may claim, or keep working, this task: `forbidden`
 * without read and task.claim in its channel; then whatever holds the task
 * itself (`requireExecutable`, approval.ts): `external_root` for an untrusted
 * root, `risk_held` where a risk policy enforces, and `approval_required`
 * where the channel's approval policy wants an approval it doesn't have. Each
 * may have changed since the task was made or claimed. A claim from a channel
 * filters by the same rules.
 */
export function requireClaimRights(sql: SqlReader, actor: Actor, task: { id: string; channel: string; owner: string }) {
  if (!canClaimIn(loadAccess(sql, actor), task.channel)) {
    throw new BoardError(
      "forbidden",
      `You can't claim or work tasks in #${task.channel}; that takes read and task.claim. Ask someone who manages it for access.`,
    );
  }
  requireExecutable(sql, task);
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

/** Whether a grant's scope covers every channel a scope can ever hold, including ones not created yet. */
function coversWhole(grantScope: string, scope: string): boolean {
  if (grantScope === "/") return true;
  if (!scope.endsWith("/")) return covers(grantScope, scope);
  // A subtree is covered whole only by the same or a wider subtree.
  return grantScope.endsWith("/") && covers(grantScope, scope.slice(0, -1));
}

/**
 * Whether the actor can read every channel, now and later: each private scope
 * is covered whole by a read grant. Events without a message, such as
 * `channel.created`, need this. Decided by scopes, not by the channels that
 * happen to exist.
 */
export function readsEverything(access: Access): boolean {
  if (access.principal === "board") return true;
  return access.privateScopes.every((scope) =>
    access.grants.some((g) => (g.permission === "read" || g.permission === "all") && coversWhole(g.scope, scope)),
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

/** SQL that keeps actors the caller can see, over alias `a`: members, the caller's own profiles, and actors who wrote where the caller reads. */
export function visibleActorClause(access: Access, hidden: string[]): { sql: string; bindings: string[] } {
  const readable = readableClause("vm.channel", hidden);
  return {
    sql: `(a.profile IS NULL OR a.principal = ? OR EXISTS (SELECT 1 FROM messages vm WHERE vm.author = a.id AND ${readable.sql}))`,
    bindings: [access.principal, ...readable.bindings],
  };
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
