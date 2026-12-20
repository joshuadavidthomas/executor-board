/**
 * Each linked repository's Vouch list (trust.ts): parsed from VOUCHED.td or
 * .github/VOUCHED.td, fetched with no transaction open, then cached in one.
 * A new link or a saved one reads it, a push that touches it rereads it
 * (webhook.ts), and an hourly job rereads lists not read in the last hour.
 */
import { Clock, Effect } from "effect";
import type { Db } from "../db.ts";
import { githubApi, type GitHubError, type Via } from "./github.ts";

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
type Found = { path: string; sha: string | null; entries: VouchEntry[] } | null;

const decodeBase64 = (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

/** The repository's list from the contents API, or null when neither path has one (404 on both). */
const fetchVouchList = (account: Via, repo: string): Effect.Effect<Found, GitHubError | string> =>
  Effect.gen(function* () {
    for (const path of VOUCH_PATHS) {
      const file = yield* githubApi<Contents>(account, "GET", `/repos/${repo}/contents/${path}`).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.succeed(undefined),
        ),
      );
      if (file === undefined) continue;
      if ((file.type ?? "file") !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
        return yield* Effect.fail(`${path} isn't a file the board can read`);
      }
      return { path, sha: file.sha ?? null, entries: parseVouched(decodeBase64(file.content)) };
    }
    return null;
  });

/** Cache what a fetch found, or record why it failed and keep the last good list. Skipped when the repository was unlinked meanwhile. */
const cacheList = (db: Db, repo: string, outcome: { found: Found } | { error: string }, now: number) =>
  Effect.gen(function* () {
    if (!(yield* db.first("SELECT 1 FROM sync_repos WHERE provider = 'github' AND repo = ?", repo))) return;
    if ("error" in outcome) {
      yield* db.run(
        `INSERT INTO vouch_lists (repo, checked_at, last_error) VALUES (?, ?, ?)
         ON CONFLICT (repo) DO UPDATE SET checked_at = excluded.checked_at, last_error = excluded.last_error`,
        repo,
        now,
        outcome.error,
      );
      return;
    }
    const { found } = outcome;
    yield* db.run(
      `INSERT INTO vouch_lists (repo, path, sha, fetched_at, checked_at, last_error) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT (repo) DO UPDATE SET path = excluded.path, sha = excluded.sha, fetched_at = excluded.fetched_at,
         checked_at = excluded.checked_at, last_error = NULL`,
      repo,
      found?.path ?? null,
      found?.sha ?? null,
      now,
      now,
    );
    yield* db.run("DELETE FROM vouch_entries WHERE repo = ?", repo);
    for (const e of found?.entries ?? []) {
      yield* db.run("INSERT INTO vouch_entries (repo, handle_lower, status, reason) VALUES (?, ?, ?, ?)", repo, e.handle, e.status, e.reason);
    }
  });

/**
 * Fetch a linked repository's vouch list with no transaction open, then cache
 * it in one. No list on either path clears the cache, so the `vouch` policy
 * goes by `author_association` alone; a failed fetch records its error and
 * keeps the last good list.
 */
export const refreshVouchList = (db: Db, via: Via, repo: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const outcome = yield* fetchVouchList(via, repo).pipe(
      Effect.map((found) => ({ found })),
      Effect.catch((error) => Effect.succeed({ error: (typeof error === "string" ? error : error.message).slice(0, 300) })),
    );
    const now = yield* Clock.currentTimeMillis;
    yield* db.transaction(cacheList(db, repo, outcome, now));
  });

/** Forget a repository's list, when it's unlinked. Runs in the unlink's transaction. */
export const dropVouchList = (db: Db, repo: string) =>
  Effect.andThen(db.run("DELETE FROM vouch_lists WHERE repo = ?", repo), db.run("DELETE FROM vouch_entries WHERE repo = ?", repo));

/** A list read longer ago than this is due; a little under an hour, so each hourly sweep rereads it. */
export const REFRESH_EVERY_MS = 55 * 60 * 1000;
const REFRESH_PER_SWEEP = 5;

/** Linked repositories whose list is due, oldest first. */
export const dueVouchLists = (db: Db, now: number) =>
  Effect.map(
    db.all<{ repo: string }>(
      `SELECT r.repo FROM sync_repos r LEFT JOIN vouch_lists v ON v.repo = r.repo
       WHERE r.provider = 'github' AND (v.checked_at IS NULL OR v.checked_at <= ?)
       ORDER BY COALESCE(v.checked_at, 0), r.repo LIMIT ${REFRESH_PER_SWEEP}`,
      now - REFRESH_EVERY_MS,
    ),
    (rows) => rows.map((r) => r.repo),
  );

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
export const vouchStatus = (db: Db, repo: string) =>
  Effect.gen(function* () {
    const list = yield* db.first<{ path: string | null; fetched_at: number | null; checked_at: number; last_error: string | null }>(
      "SELECT path, fetched_at, checked_at, last_error FROM vouch_lists WHERE repo = ?",
      repo,
    );
    const counts = Object.fromEntries(
      (yield* db.all<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM vouch_entries WHERE repo = ? GROUP BY status", repo)).map(
        (r) => [r.status, r.n],
      ),
    );
    return {
      ...(list?.path ? { path: list.path } : {}),
      vouched: counts["vouched"] ?? 0,
      denounced: counts["denounced"] ?? 0,
      ...(list?.fetched_at ? { fetchedAt: new Date(list.fetched_at).toISOString() } : {}),
      ...(list ? { checkedAt: new Date(list.checked_at).toISOString() } : {}),
      ...(list?.last_error ? { error: list.last_error } : {}),
    };
  });
