import { Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import type { Actor } from "./identity.ts";
import type { Clause } from "./selectors.ts";
import { validateChannel } from "./validate.ts";

/**
 * Per-channel access, following Vercel Board's grant precedence model:
 *
 * For a caller and a channel, among grants naming the caller (individual,
 * `all-users`, or `everyone`):
 *   1. Most specific pattern wins: exact channel > longest subtree > `/`.
 *   2. At that pattern, closest principal wins: individual > `all-users` > `everyone`.
 *   3. Grants tied there add up (`none` gives no permissions; `all` gives all).
 *   4. `everyone` never lets anyone in by itself: it only applies when another
 *      grant (such as `all-users` at `/` or an individual grant) already lets
 *      the caller in.
 *   5. Grants apply to board owners too (a channel closed to `everyone` is
 *      closed to owners who have no grant there), while board owners can always
 *      change grants.
 *
 * Every board implicitly starts with `all-users` holding `read`, `post`,
 * `react`, `label` at `/` unless explicit `all-users` grants at `/` override it.
 * `manage` implies `sync` for people.
 *
 * Task permissions (`task.*`) are an Executor extension kept off by default:
 * granting only `task.*` (or creating a channel) adds task permissions without
 * shadowing channel permissions (`read`, `post`, `react`, `label`), while `none`
 * or a narrower channel grant overrides wider `all` grants.
 */
export const TASK_PERMISSIONS = ["task.create", "task.assign", "task.claim", "task.approve"] as const;
export const CHANNEL_PERMISSIONS = ["read", "post", "react", "label", "manage", "sync"] as const;
export const PERMISSIONS = [...CHANNEL_PERMISSIONS, ...TASK_PERMISSIONS] as const;
export type Permission = (typeof PERMISSIONS)[number];
const MEMBER_DEFAULTS: readonly Permission[] = ["read", "post", "react", "label"];
const CHANNEL_SET: ReadonlySet<string> = new Set(CHANNEL_PERMISSIONS);
const TASK_SET: ReadonlySet<string> = new Set(TASK_PERMISSIONS);

export const EVERYONE = "everyone";
export const ALL_USERS = "all-users";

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

export type Grant = {
  /** Who the grant names: `user:<id>`, `"all-users"`, or `"everyone"`. Omit in tests for the Access principal. */
  principal?: string | undefined;
  scope: string;
  permission: string;
};

export type Access = {
  principal: string;
  /** Legacy `private_scopes` rows (treated as `everyone = none` on those scopes). */
  privateScopes: string[];
  grants: Grant[];
  /** Channels this principal (or its profiles) created, conferring `task.*` unless denied. */
  creatorChannels?: string[] | undefined;
  /** The principal's organization role (from its session or `actors.org_role`), or null if none. */
  orgRole?: string | null | undefined;
};

export type DecidedBy = {
  scope: string;
  principal: string;
  permissions: string[];
};

/**
 * What a principal may do, from its grants, `all-users`/`everyone` grants,
 * legacy `private_scopes`, channels it created, and its organization role.
 * For an Actor the role is the one its session gave now; for a bare id it's
 * the role the board last saw (`actors.org_role`).
 */
export const loadAccess = (db: Db, actorOrPrincipal: Actor | string): Effect.Effect<Access> =>
  Effect.gen(function* () {
    const principal = typeof actorOrPrincipal === "string" ? principalOf(actorOrPrincipal) : actorOrPrincipal.principal;
    const role =
      typeof actorOrPrincipal === "string"
        ? ((yield* db.first<{ org_role: string | null }>("SELECT org_role FROM actors WHERE id = ?", principal))?.org_role ?? null)
        : actorOrPrincipal.orgRole;
    const privateScopes = (yield* db.all<{ scope: string }>("SELECT scope FROM private_scopes")).map((r) => r.scope);
    const grants = yield* db.all<{ principal: string; scope: string; permission: string }>(
      "SELECT principal, scope, permission FROM grants WHERE principal IN (?, ?, ?)",
      principal,
      ALL_USERS,
      EVERYONE,
    );
    const creatorChannels =
      principal === EVERYONE || principal === ALL_USERS || principal === "board"
        ? []
        : (yield* db.all<{ path: string }>(
            "SELECT path FROM channels WHERE created_by = ? OR substr(created_by, 1, length(?) + 1) = ? || '+'",
            principal,
            principal,
            principal,
          )).map((c) => c.path);
    return {
      principal,
      privateScopes,
      grants: [...grants, ...roleGrants(role, principal)],
      creatorChannels,
      orgRole: role,
    };
  });

/** An organization owner or admin holds `all` at `/` (subject to narrower grants). */
export const roleGrants = (role: string | null | undefined, principal?: string): Grant[] =>
  role && ADMIN_ROLES.has(role) ? [{ ...(principal ? { principal } : {}), scope: "/", permission: "all" }] : [];

/**
 * Whether the principal is a board owner/admin: an organization owner or admin
 * (their Executor role), or — when the host sends no role — someone with an
 * individual `all` or `manage` grant at `/`.
 */
export function isBoardOwner(access: Access): boolean {
  if (access.principal === "board") return true;
  if (access.principal === EVERYONE || access.principal === ALL_USERS) return false;
  if (access.orgRole === "owner" || access.orgRole === "admin") return true;
  if (access.orgRole === "member") return false;
  return access.grants.some(
    (g) => (g.principal ?? access.principal) === access.principal && g.scope === "/" && (g.permission === "all" || g.permission === "manage"),
  );
}

/** Specificity rank of a scope covering a channel: exact > longest subtree > `/`. */
function patternRank(scope: string): [number, number] {
  if (scope === "/") return [0, 0];
  if (scope.endsWith("/")) return [1, scope.length];
  return [2, scope.length];
}

function compareRank(a: [number, number], b: [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}

function principalTier(principal: string): number {
  if (principal === EVERYONE) return 1;
  if (principal === ALL_USERS) return 2;
  return 3;
}

type NormGrant = { principal: string; scope: string; permission: string };

/** Normalize grants: add implicit `all-users` `/` defaults unless overridden, and legacy `privateScopes` as `everyone = none`. */
function effectiveGrants(access: Access): NormGrant[] {
  const norm: NormGrant[] = access.grants.map((g) => ({
    principal: g.principal ?? access.principal,
    scope: g.scope,
    permission: g.permission,
  }));
  // Include org role grant if caller constructed Access in tests with orgRole directly.
  if (
    access.orgRole &&
    ADMIN_ROLES.has(access.orgRole) &&
    !norm.some((g) => g.principal === access.principal && g.scope === "/" && g.permission === "all")
  ) {
    norm.push({ principal: access.principal, scope: "/", permission: "all" });
  }
  // Legacy privateScopes rows behave as `everyone = none` unless an explicit `everyone` grant exists at that scope.
  for (const scope of access.privateScopes) {
    if (!norm.some((g) => g.principal === EVERYONE && g.scope === scope)) {
      norm.push({ principal: EVERYONE, scope, permission: "none" });
    }
  }
  // Implicit g1: every member holds MEMBER_DEFAULTS at `/` unless explicit `all-users` grants at `/` replace it.
  const hasRootAllUsers = norm.some((g) => g.principal === ALL_USERS && g.scope === "/");
  if (!hasRootAllUsers && access.principal !== EVERYONE) {
    for (const permission of MEMBER_DEFAULTS) {
      norm.push({ principal: ALL_USERS, scope: "/", permission });
    }
  }
  return norm;
}

/** Pick the winning `(scope, principal)` group among matching grants by pattern specificity then principal tier. */
function pickWinners(grants: readonly NormGrant[]): { scope: string; principal: string; permissions: string[] } | undefined {
  if (grants.length === 0) return undefined;
  let bestRank: [number, number] = [-1, -1];
  let bestTier = -1;
  let bestScope = "";
  let bestPrincipal = "";
  let winners: string[] = [];
  for (const g of grants) {
    const rank = patternRank(g.scope);
    const tier = principalTier(g.principal);
    const cmp = compareRank(rank, bestRank);
    if (cmp > 0 || (cmp === 0 && tier > bestTier)) {
      bestRank = rank;
      bestTier = tier;
      bestScope = g.scope;
      bestPrincipal = g.principal;
      winners = [g.permission];
    } else if (cmp === 0 && tier === bestTier) {
      winners.push(g.permission);
    }
  }
  return { scope: bestScope, principal: bestPrincipal, permissions: [...new Set(winners)] };
}

/**
 * Resolve all permissions for `access` on `channel` and explain which grant
 * decided the channel permissions (`decidedBy`).
 */
export function resolveChannel(access: Access, channel: string): { permissions: Set<Permission>; decidedBy?: DecidedBy } {
  if (access.principal === "board") {
    return { permissions: new Set(PERMISSIONS), decidedBy: { scope: "/", principal: "board", permissions: ["all"] } };
  }
  const all = effectiveGrants(access);
  // `everyone` never lets anyone in by itself: only applies if another grant (individual or `all-users`) lets the caller in.
  const hasBase =
    access.principal !== EVERYONE &&
    all.some((g) => (g.principal === access.principal || g.principal === ALL_USERS) && g.permission !== "none");
  const applicable = all.filter((g) => {
    if (!covers(g.scope, channel)) return false;
    if (g.principal === access.principal) return true;
    if (g.principal === ALL_USERS) return access.principal !== EVERYONE;
    if (g.principal === EVERYONE) return hasBase || access.principal === EVERYONE;
    return false;
  });

  // 1. Channel permissions: ignore pure `task.*` grants so adding a task permission doesn't strip channel defaults.
  const channelGrants = applicable.filter((g) => CHANNEL_SET.has(g.permission) || g.permission === "all" || g.permission === "none");
  const chWin = pickWinners(channelGrants);
  const perms = new Set<Permission>();
  let channelDenied = false;
  if (chWin) {
    if (chWin.permissions.includes("none")) {
      channelDenied = true;
    } else if (chWin.permissions.includes("all")) {
      for (const p of CHANNEL_PERMISSIONS) perms.add(p);
    } else {
      for (const p of chWin.permissions) {
        if (CHANNEL_SET.has(p)) perms.add(p as Permission);
        if (p === "manage") perms.add("sync");
      }
    }
  }

  // 2. Task permissions: evaluated over all applicable grants so narrower `none` or channel-only grants override wider `all`.
  const taskWin = pickWinners(applicable);
  if (taskWin && !taskWin.permissions.includes("none")) {
    if (taskWin.permissions.includes("all")) {
      for (const p of TASK_PERMISSIONS) perms.add(p);
    } else {
      for (const p of taskWin.permissions) {
        if (TASK_SET.has(p)) perms.add(p as Permission);
      }
    }
  }
  // Channel creators hold task permissions unless denied on the channel.
  if (!channelDenied && access.creatorChannels?.includes(channel) && perms.size > 0) {
    for (const p of TASK_PERMISSIONS) perms.add(p);
  }

  return {
    permissions: perms,
    ...(chWin ? { decidedBy: { scope: chWin.scope, principal: chWin.principal, permissions: chWin.permissions } } : {}),
  };
}

/** Whether a regular member (with no individual grant) cannot read `channel`. */
export function isPrivate(access: Pick<Access, "privateScopes" | "grants">, channel: string): boolean {
  const memberView: Access = {
    principal: "user:__default__",
    privateScopes: access.privateScopes,
    grants: access.grants.filter((g) => g.principal === ALL_USERS || g.principal === EVERYONE),
    orgRole: "member",
  };
  return !can(memberView, channel, "read");
}

export function can(access: Access, channel: string, permission: Permission): boolean {
  if (access.principal === "board") return true;
  return resolveChannel(access, channel).permissions.has(permission);
}

export function permissionsIn(access: Access, channel: string): Permission[] {
  if (access.principal === "board") return [...PERMISSIONS];
  const resolved = resolveChannel(access, channel).permissions;
  return PERMISSIONS.filter((p) => resolved.has(p));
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

/**
 * Whether `access` can manage grants on `scope`. Board owners can always change
 * grants (even on closed channels); non-owners need `manage` across the whole scope.
 */
export function canManageScope(access: Access, scope: string): boolean {
  if (isBoardOwner(access)) return true;
  return holdsOnScope(access, scope, "manage");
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
 * Representative channel probes covering every equivalence region inside `scope`
 * induced by `access`'s grants and private scopes (including future channels).
 */
function scopeProbes(access: Access, scope: string): string[] {
  if (scope !== "/" && !scope.endsWith("/")) return [scope];
  const probes = new Set<string>();
  if (scope === "/") {
    probes.add("__probe__");
  } else {
    const base = scope.slice(0, -1);
    probes.add(base);
    probes.add(`${base}/__probe__`);
  }
  const mentioned = new Set<string>([...access.privateScopes, ...access.grants.map((g) => g.scope)]);
  for (const s of mentioned) {
    if (s === "/" || !scopesOverlap(scope, s)) continue;
    if (s.endsWith("/")) {
      const b = s.slice(0, -1);
      if (covers(scope, b)) probes.add(b);
      if (covers(scope, `${b}/__probe__`)) probes.add(`${b}/__probe__`);
    } else if (covers(scope, s)) {
      probes.add(s);
    }
  }
  return [...probes];
}

/**
 * Whether the principal holds `permission` across every channel `scope` can
 * ever hold.
 */
export function holdsOnScope(access: Access, scope: string, permission: Permission): boolean {
  if (access.principal === "board") return true;
  return scopeProbes(access, scope).every((ch) => can(access, ch, permission));
}

/**
 * Whether the actor can read every channel, now and later. Events without a
 * message, such as `channel.created`, need this. Decided by scopes, not by the
 * channels that happen to exist.
 */
export function readsEverything(access: Access): boolean {
  return holdsOnScope(access, "/", "read");
}

/** Every known channel the actor can't read, for `NOT IN` filters. */
export const hiddenChannels = (db: Db, access: Access): Effect.Effect<string[]> =>
  readsEverything(access)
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
     SELECT ?, '/', 'all', 'board', ? WHERE NOT EXISTS (SELECT 1 FROM grants WHERE scope = '/' AND principal NOT IN ('everyone', 'all-users') AND permission IN ('all', 'manage'))`,
    principal,
    now,
  );
