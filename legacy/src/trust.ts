import type { MutationContext, SqlReader } from "apps";
import { BoardError } from "./errors.js";
import { githubApi, GitHubError, type GitHubAccount } from "./github.js";
import type { requirements } from "./requirements.js";

// Trust for content synced in from GitHub, modeled on Mitchell Hashimoto's
// Vouch (https://github.com/mitchellh/vouch). Each synced repository has a
// policy (`sync_repos.trust_policy`), and may keep a vouch list in VOUCHED.td
// or .github/VOUCHED.td, which maintainers manage with Vouch's own GitHub
// Actions; the board only reads it.
//
// Each inbound message has its own trust, computed when it's read from what
// sync stored at ingest (the author's login, `author_association` and whether
// it's a bot), the repository's policy and its cached list. So a change to the
// policy or the list applies to later reads and claims. Whether a message
// wakes agents is decided once, at ingest (messages.ts).
//
//   trusted      behaves like board content
//   quarantined  no `message.posted`, no inbox items for profiles, and a
//                thread rooted in it can't become a task or be claimed
//                (`tasks.promote` writes a task of your own instead)
//   denounced    all of that, and profiles read it withheld; it can't be promoted

export const TRUST_POLICIES = ["quarantine", "vouch", "open"] as const;
export type TrustPolicy = (typeof TRUST_POLICIES)[number];
export type Trust = "trusted" | "quarantined" | "denounced";
export type TrustReason = "collaborator" | "bot" | "vouched" | "unknown" | "denounced" | "policy-open" | "policy-quarantine";
export type MessageTrust = { trust: Trust; trustReason: TrustReason };

/** A GitHub user (`github:<id>`, made by sync.ts) or the GitHub principal. */
export const isExternalActor = (id: string) => id === "github" || id.startsWith("github:");

/** SQL true when the actor id in `column` is external, as `isExternalActor` decides. */
export const externalActorSql = (column: string) => `(${column} = 'github' OR ${column} LIKE 'github:%')`;

/** The associations Vouch lets through without a list entry, as `author_association` names them. */
const COLLABORATOR_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

const TRUSTED_REASONS: readonly TrustReason[] = ["collaborator", "bot", "vouched", "policy-open"];

const trustFor = (reason: TrustReason): Trust =>
  reason === "denounced" ? "denounced" : TRUSTED_REASONS.includes(reason) ? "trusted" : "quarantined";

/**
 * The one statement of the trust rule: SQL giving the trust reason of the
 * message whose id is `idExpr`, or NULL for content written on the board. A
 * denounced author is denounced under every policy, collaborators included. A
 * repository that's no longer linked counts as `vouch`.
 */
export function trustReasonSql(idExpr: string): string {
  return `(SELECT CASE
      WHEN NOT ${externalActorSql("tm.author")} THEN NULL
      WHEN tv.status = 'denounced' THEN 'denounced'
      WHEN tr.trust_policy = 'quarantine' THEN 'policy-quarantine'
      WHEN tr.trust_policy = 'open' THEN 'policy-open'
      WHEN tc.author_association IN (${COLLABORATOR_ASSOCIATIONS.map((a) => `'${a}'`).join(", ")}) THEN 'collaborator'
      WHEN tc.author_bot = 1 THEN 'bot'
      WHEN tv.status = 'vouched' THEN 'vouched'
      ELSE 'unknown' END
    FROM messages tm
    LEFT JOIN sync_copies tc ON tc.message_id = tm.id AND tc.provider = 'github'
    LEFT JOIN sync_repos tr ON tr.provider = 'github' AND tr.repo = tc.repo
    LEFT JOIN vouch_entries tv ON tv.repo = tc.repo AND tv.handle_lower = lower(tc.author_login)
    WHERE tm.id = ${idExpr})`;
}

/** SQL true when the message `idExpr` names is board content or trusted. */
export const trustedSql = (idExpr: string) =>
  `COALESCE(${trustReasonSql(idExpr)}, 'board') IN ('board', ${TRUSTED_REASONS.map((r) => `'${r}'`).join(", ")})`;

/** The trust of each external message among `ids`; board content has none. */
export function trustOf(sql: SqlReader, ids: readonly string[]): Map<string, MessageTrust> {
  const rows = sql
    .exec<{ id: string; reason: TrustReason | null }>(
      `SELECT j.value AS id, ${trustReasonSql("j.value")} AS reason FROM json_each(?) j`,
      JSON.stringify(ids),
    )
    .toArray();
  return new Map(rows.flatMap((r) => (r.reason ? [[r.id, { trust: trustFor(r.reason), trustReason: r.reason }] as const] : [])));
}

export const trustOfMessage = (sql: SqlReader, id: string): MessageTrust | undefined => trustOf(sql, [id]).get(id);

/**
 * Throw `external_root` unless the thread rooted at `root` may be worked as a
 * task: board content, or trusted GitHub content. Converting a thread, every
 * claim step and approving check this, so a task made before its root lost
 * trust can't be claimed, or approved, either.
 */
export function requireTrustedRoot(sql: SqlReader, root: string, doing: "convert" | "claim" | "approve") {
  const t = trustOfMessage(sql, root);
  if (!t || t.trust === "trusted") return;
  const why = `came in from GitHub and is ${t.trust} (${t.trustReason})`;
  throw new BoardError(
    "external_root",
    doing === "convert"
      ? `${root} ${why}, so it can't become a task as it is. Read it, then write the work yourself with tasks.promote, which links back to it.`
      : doing === "approve"
        ? `Task ${root} is rooted in a message that ${why}; an approval doesn't override trust. Write the work yourself with tasks.promote, which links back to it.`
        : `Task ${root} is rooted in a message that ${why}, so it can't be claimed. Write the work yourself with tasks.promote, which links back to it.`,
  );
}

// ---------------------------------------------------------------------------
// Vouch lists

/** Where Vouch keeps its list, in the order Vouch looks. */
export const VOUCH_PATHS = ["VOUCHED.td", ".github/VOUCHED.td"] as const;

export type VouchEntry = { handle: string; status: "vouched" | "denounced"; reason: string | null };

const LOGIN = /^[a-z0-9][a-z0-9-]{0,38}(\[bot\])?$/;

/**
 * Parse Vouch's file format: one handle per line, `#` starting a comment line,
 * an optional `platform:` prefix (default `github`; other platforms are
 * skipped), a leading `-` to denounce, and optional details after a space.
 * Handles are lowercase, as Vouch compares them. A handle both vouched and
 * denounced is denounced.
 */
export function parseVouched(text: string): VouchEntry[] {
  const entries = new Map<string, VouchEntry>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const first = line.split(/\s/, 1)[0]!;
    const denounced = first.startsWith("-");
    const qualified = denounced ? first.slice(1) : first;
    const colon = qualified.indexOf(":");
    if (colon !== -1 && qualified.slice(0, colon).toLowerCase() !== "github") continue;
    const handle = qualified.slice(colon + 1).replace(/^@/, "").toLowerCase();
    if (!LOGIN.test(handle) || entries.get(handle)?.status === "denounced") continue;
    const reason = line.slice(first.length).trim() || null;
    entries.set(handle, { handle, status: denounced ? "denounced" : "vouched", reason });
  }
  return [...entries.values()];
}

type Contents = { type?: string; sha?: string; content?: string; encoding?: string };

function decodeBase64(text: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
}

/** The repository's list from the contents API, or null when neither path has one (404 on both). */
async function fetchVouchList(fetch: typeof globalThis.fetch, account: GitHubAccount, repo: string) {
  for (const path of VOUCH_PATHS) {
    let file: Contents;
    try {
      file = await githubApi<Contents>(fetch, account, "GET", `/repos/${repo}/contents/${path}`);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) continue;
      throw error;
    }
    if ((file.type ?? "file") !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
      throw new Error(`${path} isn't a file the board can read`);
    }
    return { path, sha: file.sha ?? null, entries: parseVouched(decodeBase64(file.content)) };
  }
  return null;
}

type RefreshContext = { sql: MutationContext<typeof requirements>["sql"]; fetch: typeof globalThis.fetch };

/**
 * Fetch a linked repository's vouch list, then cache it, outside any
 * transaction while GitHub answers. No list on either path clears the cache,
 * so the `vouch` policy goes by `author_association` alone; a failed fetch
 * records its error and keeps the last good list.
 */
export async function refreshVouchList(ctx: RefreshContext, account: GitHubAccount | undefined, repo: string): Promise<void> {
  let found: Awaited<ReturnType<typeof fetchVouchList>> = null;
  let error: string | null = null;
  try {
    if (!account) throw new Error("No GitHub account is linked to the board");
    found = await fetchVouchList(ctx.fetch, account, repo);
  } catch (e) {
    error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }
  const now = Date.now();
  ctx.sql.transaction((sql) => {
    // Unlinked while GitHub answered: keep nothing.
    if (!sql.exec("SELECT 1 FROM sync_repos WHERE provider = 'github' AND repo = ?", repo).toArray().length) return;
    if (error !== null) {
      sql.exec(
        `INSERT INTO vouch_lists (repo, checked_at, last_error) VALUES (?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET checked_at = excluded.checked_at, last_error = excluded.last_error`,
        repo,
        now,
        error,
      );
      return;
    }
    sql.exec(
      `INSERT INTO vouch_lists (repo, path, sha, fetched_at, checked_at, last_error) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT (repo) DO UPDATE SET path = excluded.path, sha = excluded.sha, fetched_at = excluded.fetched_at,
         checked_at = excluded.checked_at, last_error = NULL`,
      repo,
      found?.path ?? null,
      found?.sha ?? null,
      now,
      now,
    );
    sql.exec("DELETE FROM vouch_entries WHERE repo = ?", repo);
    for (const e of found?.entries ?? []) {
      sql.exec("INSERT INTO vouch_entries (repo, handle_lower, status, reason) VALUES (?, ?, ?, ?)", repo, e.handle, e.status, e.reason);
    }
  });
}

/** Forget a repository's list, when it's unlinked. */
export function dropVouchList(sql: SqlReader, repo: string) {
  sql.exec("DELETE FROM vouch_lists WHERE repo = ?", repo);
  sql.exec("DELETE FROM vouch_entries WHERE repo = ?", repo);
}

const REFRESH_EVERY_MS = 60 * 60 * 1000;
const REFRESH_PER_SWEEP = 5;

/** Linked repositories whose list wasn't checked in the last hour, oldest first. */
export function dueVouchLists(sql: SqlReader, now: number): string[] {
  return sql
    .exec<{ repo: string }>(
      `SELECT r.repo FROM sync_repos r LEFT JOIN vouch_lists v ON v.repo = r.repo
       WHERE r.provider = 'github' AND (v.checked_at IS NULL OR v.checked_at <= ?)
       ORDER BY COALESCE(v.checked_at, 0), r.repo LIMIT ${REFRESH_PER_SWEEP}`,
      now - REFRESH_EVERY_MS,
    )
    .toArray()
    .map((r) => r.repo);
}

export type Push = {
  ref?: string;
  repository?: { full_name: string; default_branch?: string };
  commits?: { added?: string[]; removed?: string[]; modified?: string[] }[];
};

/** Whether a `push` to the default branch added, changed or removed the vouch list. */
export function touchesVouchList(push: Push): boolean {
  const branch = push.repository?.default_branch;
  if (branch && push.ref !== `refs/heads/${branch}`) return false;
  const paths: readonly string[] = VOUCH_PATHS;
  return (push.commits ?? []).some((c) => [...(c.added ?? []), ...(c.removed ?? []), ...(c.modified ?? [])].some((p) => paths.includes(p)));
}

/** A repository's list as sync status reports it. */
export function vouchStatus(sql: SqlReader, repo: string) {
  const list = sql
    .exec<{ path: string | null; fetched_at: number | null; checked_at: number; last_error: string | null }>(
      "SELECT path, fetched_at, checked_at, last_error FROM vouch_lists WHERE repo = ?",
      repo,
    )
    .toArray()[0];
  const counts = Object.fromEntries(
    sql
      .exec<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM vouch_entries WHERE repo = ? GROUP BY status", repo)
      .toArray()
      .map((r) => [r.status, r.n]),
  );
  return {
    ...(list?.path ? { path: list.path } : {}),
    vouched: counts.vouched ?? 0,
    denounced: counts.denounced ?? 0,
    ...(list?.fetched_at ? { fetchedAt: new Date(list.fetched_at).toISOString() } : {}),
    ...(list ? { checkedAt: new Date(list.checked_at).toISOString() } : {}),
    ...(list?.last_error ? { error: list.last_error } : {}),
  };
}
