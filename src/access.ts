import { Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import type { Actor } from "./identity.ts";
import type { Clause } from "./selectors.ts";
import { validateChannel } from "./validate.ts";

/**
 * Per-channel access. Every member can read, post, react and label in a
 * channel no private scope covers. In a private channel each of those needs a
 * grant whose scope covers it. `manage` (grant, revoke, change privacy),
 * `sync` (link to GitHub) and the task permissions always need a grant, except
 * that whoever created a channel holds the task permissions there. A profile
 * uses its principal's grants. The organization's owners and admins (their
 * Executor role) hold `all` on the whole board, as does its first member.
 *
 * Task permissions keep posting apart from making and taking work, because a
 * task's text is instructions to whoever claims it:
 *   task.create   make a task, a plan, or a task of an existing thread
 *   task.assign   keep a task for a profile (`for`, `tasks.assign`)
 *   task.claim    claim tasks (with `read`) and keep working them
 *   task.approve  approve a task's current revision, or revoke an approval
 */
export const TASK_PERMISSIONS = ["task.create", "task.assign", "task.claim", "task.approve"] as const;
export const PERMISSIONS = ["read", "post", "react", "label", "manage", "sync", ...TASK_PERMISSIONS] as const;
export type Permission = (typeof PERMISSIONS)[number];
const MEMBER_DEFAULTS: readonly Permission[] = ["read", "post", "react", "label"];

/** Organization roles that administer the board. */
const ADMIN_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);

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

export type Grant = { scope: string; permission: string };

export type Access = {
  principal: string;
  privateScopes: string[];
  grants: Grant[];
  /** The principal's organization role (from its session or `actors.org_role`), or null if none. */
  orgRole?: string | null;
};

/**
 * What a principal may do, from its grants, the channels it created and its
 * organization role. For an Actor the role is the one its session gave now;
 * for a bare id it's the role the board last saw (`actors.org_role`).
 */
export const loadAccess = (db: Db, actorOrPrincipal: Actor | string): Effect.Effect<Access> =>
  Effect.gen(function* () {
    const principal = typeof actorOrPrincipal === "string" ? principalOf(actorOrPrincipal) : actorOrPrincipal.principal;
    const role =
      typeof actorOrPrincipal === "string"
        ? ((yield* db.first<{ org_role: string | null }>("SELECT org_role FROM actors WHERE id = ?", principal))?.org_role ?? null)
        : actorOrPrincipal.orgRole;
    const privateScopes = yield* db.all<{ scope: string }>("SELECT scope FROM private_scopes");
    const grants = yield* db.all<Grant>("SELECT scope, permission FROM grants WHERE principal = ?", principal);
    return {
      principal,
      privateScopes: privateScopes.map((r) => r.scope),
      grants: [...grants, ...(yield* creatorGrants(db, principal)), ...roleGrants(role)],
      orgRole: role,
    };
  });

/**
 * Whether the principal is a board owner/admin: an organization owner or admin
 * (their Executor role), or — when the host sends no role — someone who
 * manages the whole board (`/`).
 */
export function isBoardOwner(access: Access): boolean {
  if (access.principal === "board") return true;
  if (access.orgRole === "owner" || access.orgRole === "admin") return true;
  if (access.orgRole === "member") return false;
  return canManageScope(access, "/");
}

/** An organization owner or admin holds `all` on the board. */
export const roleGrants = (role: string | null | undefined): Grant[] =>
  role && ADMIN_ROLES.has(role) ? [{ scope: "/", permission: "all" }] : [];

/**
 * The task permissions a principal holds in each channel it, or one of its
 * profiles, created. Derived from `channels.created_by`, so they aren't
 * listed as grants.
 */
const creatorGrants = (db: Db, principal: string) =>
  Effect.map(
    db.all<{ path: string }>(
      "SELECT path FROM channels WHERE created_by = ? OR substr(created_by, 1, length(?) + 1) = ? || '+'",
      principal,
      principal,
      principal,
    ),
    (rows) => rows.flatMap((c) => TASK_PERMISSIONS.map((permission) => ({ scope: c.path, permission }))),
  );

export function isPrivate(access: Pick<Access, "privateScopes">, channel: string): boolean {
  return access.privateScopes.some((scope) => covers(scope, channel));
}

export function can(access: Access, channel: string, permission: Permission): boolean {
  // The board itself (lease sweeps) acts everywhere.
  if (access.principal === "board") return true;
  const granted = access.grants.some(
    (g) =>
      (g.permission === permission || g.permission === "all" || (permission === "sync" && g.permission === "manage")) &&
      covers(g.scope, channel),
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

/** Fail `forbidden` unless the actor may do this in the channel; gives the access it loaded. */
export const requireAccess = (
  db: Db,
  actor: Actor,
  channel: string,
  permission: Permission,
  loaded?: Access,
): Effect.Effect<Access, BoardError> =>
  Effect.gen(function* () {
    const access = loaded ?? (yield* loadAccess(db, actor));
    if (can(access, channel, permission)) return access;
    return yield* boardError(
      "forbidden",
      permission === "read"
        ? `You can't read #${channel}; it is private. Ask someone who manages it for access.`
        : `You can't ${permission} in #${channel}. Ask someone who manages it for access.`,
    );
  });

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
export function coversWhole(grantScope: string, scope: string): boolean {
  if (grantScope === "/") return true;
  if (!scope.endsWith("/")) return covers(grantScope, scope);
  // A subtree is covered whole only by the same or a wider subtree.
  return grantScope.endsWith("/") && covers(grantScope, scope.slice(0, -1));
}

/** Whether two scopes can both cover some channel path. */
function scopesOverlap(a: string, b: string): boolean {
  if (a === "/" || b === "/") return true;
  if (a.endsWith("/") && b.endsWith("/")) return covers(a, b.slice(0, -1)) || covers(b, a.slice(0, -1));
  if (a.endsWith("/")) return covers(a, b);
  if (b.endsWith("/")) return covers(b, a);
  return a === b;
}

/**
 * Whether the principal holds `permission` across every channel `scope` can
 * ever hold. Member defaults hold everywhere not covered by a private scope;
 * `manage` implies `sync`.
 */
export function holdsOnScope(access: Access, scope: string, permission: Permission): boolean {
  if (access.principal === "board") return true;
  const grantMatches = (g: Grant, target: string) =>
    (g.permission === permission || g.permission === "all" || (permission === "sync" && g.permission === "manage")) &&
    coversWhole(g.scope, target);
  if (access.grants.some((g) => grantMatches(g, scope))) return true;
  if (!MEMBER_DEFAULTS.includes(permission)) return false;
  return access.privateScopes.every((priv) => {
    if (!scopesOverlap(priv, scope)) return true;
    // Two overlapping scopes are always nested: check the narrower one.
    const narrowed = coversWhole(priv, scope) ? scope : priv;
    return access.grants.some((g) => grantMatches(g, narrowed));
  });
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
export const hiddenChannels = (db: Db, access: Access): Effect.Effect<string[]> =>
  access.privateScopes.length === 0
    ? Effect.succeed([])
    : Effect.map(db.all<{ path: string }>("SELECT path FROM channels"), (rows) =>
        rows.map((c) => c.path).filter((path) => !can(access, path, "read")),
      );

/** SQL that keeps actors the caller can see, over alias `a`: members, the caller's own profiles, and actors who wrote where the caller reads. */
export function visibleActorClause(access: Access, hidden: string[]): Clause {
  const readable = readableClause("vm.channel", hidden);
  return {
    sql: `(a.profile IS NULL OR a.principal = ? OR EXISTS (SELECT 1 FROM messages vm WHERE vm.author = a.id AND ${readable.sql}))`,
    bindings: [access.principal, ...readable.bindings],
  };
}

/** SQL that keeps rows whose channel column the actor can read. */
export function readableClause(column: string, hidden: string[]): Clause {
  if (hidden.length === 0) return { sql: "1", bindings: [] };
  return { sql: `(${column} IS NULL OR ${column} NOT IN (SELECT value FROM json_each(?)))`, bindings: [JSON.stringify(hidden)] };
}

/** Make the first member to write the board's administrator. Runs in a transaction. */
export const ensureAdmin = (db: Db, principal: string, now: number) =>
  db.run(
    `INSERT INTO grants (principal, scope, permission, granted_by, created_at)
     SELECT ?, '/', 'all', 'board', ? WHERE NOT EXISTS (SELECT 1 FROM grants WHERE scope = '/' AND permission IN ('all', 'manage'))`,
    principal,
    now,
  );
