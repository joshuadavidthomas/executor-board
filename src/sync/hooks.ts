/**
 * Each linked repository's webhook at GitHub, which the board registers
 * itself: it points at the address Executor made for the linked account
 * (`github_hooks`, from webhook.ts's `register`) and is signed with the app's
 * generated `GITHUB_HOOK_SECRET`.
 *
 * `sync.link` registers a repository's hook, the account's link registers
 * hooks for repositories that lack one, and the hourly sweep retries those
 * that failed. Unlinking a repository deletes its hook; unlinking the account
 * deletes every hook it registered. Calls to GitHub run with no transaction
 * open.
 */
import type { Redacted } from "effect";
import { Effect, Redacted as R } from "effect";
import type { Db } from "../db.ts";
import { githubApi, type GitHubError, type Via } from "./github.ts";

/** What a repository's hook sends: every event the board syncs, and pushes for the Vouch list. */
export const HOOK_EVENTS = ["issues", "issue_comment", "pull_request", "pull_request_review", "pull_request_review_comment", "push"];

type Hook = { id: number; config?: { url?: string } };

const hookConfig = (url: string, secret: Redacted.Redacted<string>) => ({
  name: "web",
  active: true,
  events: HOOK_EVENTS,
  config: { url, content_type: "json", insecure_ssl: "0", secret: R.value(secret) },
});

/**
 * Register a repository's hook to `url`. When GitHub says one exists for that
 * address already (422), adopt it, setting its events and secret to ours.
 */
const createHook = (via: Via, repo: string, url: string, secret: Redacted.Redacted<string>): Effect.Effect<number, GitHubError> =>
  githubApi<Hook>(via, "POST", `/repos/${repo}/hooks`, hookConfig(url, secret)).pipe(
    Effect.map((hook) => hook.id),
    Effect.catchIf(
      (error) => error.status === 422,
      (error) =>
        githubApi<Hook[]>(via, "GET", `/repos/${repo}/hooks`).pipe(
          Effect.flatMap((hooks) => {
            const found = hooks.find((h) => h.config?.url === url);
            if (!found) return Effect.fail(error);
            return Effect.as(githubApi(via, "PATCH", `/repos/${repo}/hooks/${found.id}`, hookConfig(url, secret)), found.id);
          }),
        ),
    ),
  );

/** Delete a hook; one GitHub no longer has counts as deleted. */
export const deleteHook = (via: Via, repo: string, id: number) =>
  githubApi(via, "DELETE", `/repos/${repo}/hooks/${id}`).pipe(
    Effect.asVoid,
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.void,
    ),
  );

/** The webhook address Executor made for a linked account. */
export const hookUrl = (db: Db, accountId: string) =>
  Effect.map(db.first<{ url: string }>("SELECT url FROM github_hooks WHERE account_id = ?", accountId), (row) => row?.url);

/** Note a linked account's address, from its link hook. */
export const recordHookUrl = (db: Db, accountId: string, url: string, now: number) =>
  db.run(
    "INSERT INTO github_hooks (account_id, url, created_at) VALUES (?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET url = excluded.url",
    accountId,
    url,
    now,
  );

const recordOutcome = (db: Db, repo: string, outcome: { id: number; account: string } | { error: string }) =>
  db.run(
    "UPDATE sync_repos SET hook_id = ?, hook_account = ?, hook_error = ? WHERE provider = 'github' AND repo = ?",
    "id" in outcome ? outcome.id : null,
    "id" in outcome ? outcome.account : null,
    "error" in outcome ? outcome.error.slice(0, 300) : null,
    repo,
  );

/**
 * Register a linked repository's hook through `via`, unless it has one; the
 * outcome, or why it failed, is recorded on the link.
 */
export const setUpHook = (db: Db, via: Via, secret: Redacted.Redacted<string> | undefined, repo: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const read = yield* db.transaction(
      Effect.gen(function* () {
        const row = yield* db.first<{ hook_id: number | null }>("SELECT hook_id FROM sync_repos WHERE provider = 'github' AND repo = ?", repo);
        if (!row || row.hook_id !== null) return undefined;
        return { url: typeof via === "string" ? undefined : yield* hookUrl(db, via.id ?? "") };
      }),
    );
    if (!read) return;
    const outcome: { id: number; account: string } | { error: string } =
      typeof via === "string"
        ? { error: via }
        : !read.url
          ? { error: "The GitHub account's webhook address isn't set up; link the account again" }
          : !secret
            ? { error: "The app's GITHUB_HOOK_SECRET setting isn't set" }
            : yield* createHook(via, repo, read.url, secret).pipe(
                Effect.map((id) => ({ id, account: via.id ?? "" })),
                Effect.catch((error) => Effect.succeed({ error: error.message })),
              );
    const kept = yield* db.transaction(
      Effect.flatMap(db.first("SELECT 1 FROM sync_repos WHERE provider = 'github' AND repo = ?", repo), (linked) =>
        linked ? Effect.as(recordOutcome(db, repo, outcome), true) : Effect.succeed(false),
      ),
    );
    // A link removed meanwhile keeps no hook: delete the one just made.
    if (!kept && "id" in outcome) yield* deleteHook(via, repo, outcome.id).pipe(Effect.ignore);
  }).pipe(Effect.orDie);

const RETRY_PER_SWEEP = 5;

/** Linked repositories with no hook yet, for the sweep and an account's link. */
export const reposWithoutHook = (db: Db, limit = RETRY_PER_SWEEP) =>
  Effect.map(
    db.all<{ repo: string }>(`SELECT repo FROM sync_repos WHERE provider = 'github' AND hook_id IS NULL ORDER BY repo LIMIT ${limit}`),
    (rows) => rows.map((r) => r.repo),
  );

/** Delete every hook an account registered, when it's unlinked, and forget its address. */
export const removeAccountHooks = (db: Db, via: Via, accountId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const hooks = yield* db.all<{ repo: string; hook_id: number }>(
      "SELECT repo, hook_id FROM sync_repos WHERE provider = 'github' AND hook_account = ? AND hook_id IS NOT NULL",
      accountId,
    );
    for (const hook of hooks) {
      yield* deleteHook(via, hook.repo, hook.hook_id).pipe(
        Effect.catch((error) => Effect.logWarning(`Couldn't delete the webhook of ${hook.repo}: ${error.message}`)),
      );
    }
    yield* db.transaction(
      Effect.andThen(
        db.run(
          "UPDATE sync_repos SET hook_id = NULL, hook_account = NULL, hook_error = ? WHERE hook_account = ?",
          "The GitHub account that registered this webhook was unlinked",
          accountId,
        ),
        db.run("DELETE FROM github_hooks WHERE account_id = ?", accountId),
      ),
    );
  }).pipe(Effect.orDie);
