/**
 * The board to GitHub: only replies written on the board, only where the
 * repository's link sends replies, never for `noSync` messages or threads.
 * A board thread never opens an issue.
 *
 * A reply is queued in its write's transaction (`sync_outbox`). After the
 * write commits, a `SendReply` workflow per reply (workflow.ts) runs
 * `sendAttempt` until it's sent, dropped, or failed after five attempts,
 * which records `message.sync_failed`. An edit or delete of a reply already
 * on GitHub changes its copy there too, best effort (`mirrorChange`).
 *
 * Nothing here calls GitHub inside a transaction: an attempt reads in one,
 * calls with none open, and records in another.
 */
import { Clock, Effect } from "effect";
import type { Db } from "../db.ts";
import { getMessageRow, hydrateOne } from "../hydrate.ts";
import { BOARD_ACTOR } from "../identity.ts";
import { appendEvent } from "../log.ts";
import { recordCopy } from "./copies.ts";
import { githubApi, type Via } from "./github.ts";
import { repoRow } from "./repos.ts";

/** Marks a comment the board posted, so its echo from GitHub isn't synced back in. */
export const MARKER = /<!-- board:(msg_[0-9a-f-]+) -->/;
export const MAX_SEND_ATTEMPTS = 5;
/** A crashed attempt's claim lapses after this long. */
const CLAIM_MS = 120_000;

/** 30 s, 1, 2 and 4 minutes between attempts. */
export const sendDelayMs = (attempts: number) => 30_000 * 2 ** Math.max(0, attempts - 1);

/** The issue or pull request a board thread is a copy of. */
const threadOf = (db: Db, root: string) =>
  db.first<{ repo: string; number: number }>(
    "SELECT repo, number FROM sync_copies WHERE message_id = ? AND provider = 'github' AND kind IN ('issue', 'pull')",
    root,
  );

/** Queue a new reply for GitHub when its thread sends replies there. Runs in the posting transaction. */
export const queueOutbound = (db: Db, messageId: string, now: number) =>
  Effect.gen(function* () {
    const row = yield* getMessageRow(db, messageId);
    if (row.re === null || row.no_sync || row.author.startsWith("github:")) return false;
    const root = yield* getMessageRow(db, row.re);
    if (root.no_sync) return false;
    const thread = yield* threadOf(db, root.id);
    if (!thread || !(yield* repoRow(db, thread.repo))?.send_replies) return false;
    yield* db.run(
      "INSERT OR IGNORE INTO sync_outbox (message_id, provider, status, attempts, next_at, created_at) VALUES (?, 'github', 'pending', 0, ?, ?)",
      messageId,
      now,
      now,
    );
    return true;
  });

/** SQL for queued replies no workflow was started for yet. */
export const FRESH_SQL = "status IN ('pending', 'sending') AND started_at IS NULL";

/** Queued replies no workflow was started for yet, marked started now. Runs in a transaction. */
export const claimFreshSends = (db: Db, now: number) =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ message_id: string }>(`SELECT message_id FROM sync_outbox WHERE ${FRESH_SQL}`);
    if (rows.length) yield* db.run(`UPDATE sync_outbox SET started_at = ? WHERE ${FRESH_SQL}`, now);
    return rows.map((r) => ({ id: r.message_id, startedAt: now }));
  });

/** Drop a repository's replies still waiting to go to GitHub. Runs in a transaction. */
export const dropQueued = (db: Db, repo: string) =>
  db.run(
    `DELETE FROM sync_outbox WHERE status IN ('pending', 'sending') AND message_id IN (
       SELECT m.id FROM messages m JOIN sync_copies c ON c.message_id = m.re
       WHERE c.provider = 'github' AND c.repo = ? AND c.kind IN ('issue', 'pull'))`,
    repo,
  );

/** A board message as a GitHub comment. Mentions of GitHub users become their GitHub mentions. */
const outboundBody = (db: Db, messageId: string) =>
  Effect.gen(function* () {
    const message = yield* hydrateOne(db, messageId, BOARD_ACTOR.id);
    const text = message.text.replace(/(^|[^\w@/])@github\/([a-z0-9][a-z0-9-]*)/gi, "$1@$2");
    return `**@${message.by.handle}** on Board:\n\n${text}\n<!-- board:${messageId} -->`;
  });

type Prepared = { done: string } | { repo: string; number: number; body: string; channel: string; thread: string };

/** Claim a due reply and read what to send, or settle it when it's no longer wanted there. */
const prepareSend = (db: Db, messageId: string, now: number) =>
  Effect.gen(function* () {
    const claimed = yield* db.changed(
      `UPDATE sync_outbox SET status = 'sending', attempts = attempts + 1, next_at = ?
       WHERE message_id = ? AND status IN ('pending', 'sending') AND next_at <= ?`,
      now + CLAIM_MS,
      messageId,
      now,
    );
    if (!claimed) {
      const left = yield* db.first<{ status: string }>("SELECT status FROM sync_outbox WHERE message_id = ?", messageId);
      return { done: left?.status ?? "dropped" } satisfies Prepared;
    }
    const row = yield* getMessageRow(db, messageId);
    const thread = yield* threadOf(db, row.re ?? "");
    // Already on GitHub (a send that crashed before recording it), or no longer
    // wanted there: deleted, unlinked, or replies no longer sent.
    const copied = yield* db.first("SELECT 1 FROM sync_copies WHERE message_id = ? AND provider = 'github' AND kind = 'comment'", messageId);
    if (copied || row.deleted_at !== null || !thread || !(yield* repoRow(db, thread.repo))?.send_replies) {
      const status = copied ? "done" : "dropped";
      yield* db.run("UPDATE sync_outbox SET status = ?, last_error = NULL WHERE message_id = ?", status, messageId);
      return { done: status } satisfies Prepared;
    }
    return { ...thread, body: yield* outboundBody(db, messageId), channel: row.channel, thread: row.re ?? row.id } satisfies Prepared;
  });

type Sent = { id: number; html_url: string };

/** Record a reply GitHub took. A delivery that succeeds clears earlier failures on GitHub from view. */
const recordSent = (db: Db, messageId: string, to: Extract<Prepared, { repo: string }>, comment: Sent, now: number) =>
  Effect.gen(function* () {
    yield* recordCopy(db, { messageId, repo: to.repo, number: to.number, kind: "comment", externalId: comment.id, url: comment.html_url }, now);
    yield* db.run("UPDATE sync_outbox SET status = 'done', last_error = NULL WHERE message_id = ?", messageId);
    yield* db.run("UPDATE sync_outbox SET last_error = NULL WHERE provider = 'github' AND status = 'failed'");
    const payload = { provider: "github", repo: to.repo, url: comment.html_url };
    // A delivery receipt is bookkeeping, not activity in the thread.
    yield* appendEvent(db, { type: "message.synced", actor: BOARD_ACTOR, channel: to.channel, messageId, threadId: to.thread, payload, bump: false }, now);
    return "done";
  });

/** Record a failed attempt: retry later, or give up after the last one. Gone if the repository was unlinked meanwhile. */
const recordFailure = (db: Db, messageId: string, to: Extract<Prepared, { repo: string }>, reason: string, now: number) =>
  Effect.gen(function* () {
    const left = yield* db.first<{ attempts: number }>("SELECT attempts FROM sync_outbox WHERE message_id = ?", messageId);
    if (!left) return "dropped";
    if (left.attempts < MAX_SEND_ATTEMPTS) {
      yield* db.run(
        "UPDATE sync_outbox SET status = 'pending', last_error = ?, next_at = ? WHERE message_id = ?",
        reason,
        now + sendDelayMs(left.attempts),
        messageId,
      );
      return "pending";
    }
    yield* db.run("UPDATE sync_outbox SET status = 'failed', last_error = ? WHERE message_id = ?", reason, messageId);
    const payload = { provider: "github", repo: to.repo, error: reason };
    yield* appendEvent(db, { type: "message.sync_failed", actor: BOARD_ACTOR, channel: to.channel, messageId, threadId: to.thread, payload }, now);
    return "failed";
  });

/**
 * One attempt to send a queued reply through `via` (a reason instead of an
 * account fails the attempt). Returns the row's status afterwards:
 * `pending` means try again after `sendDelayMs`.
 */
export const sendAttempt = (db: Db, via: Via, messageId: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const prepared = yield* db.transaction(Effect.flatMap(Clock.currentTimeMillis, (now) => prepareSend(db, messageId, now))).pipe(Effect.orDie);
    if ("done" in prepared) return prepared.done;
    const path = `/repos/${prepared.repo}/issues/${prepared.number}/comments`;
    const sent = yield* githubApi<Sent>(via, "POST", path, { body: prepared.body }).pipe(
      Effect.map((comment) => ({ comment })),
      Effect.catch((error) => Effect.succeed({ error: error.message.slice(0, 300) })),
    );
    const now = yield* Clock.currentTimeMillis;
    return yield* db.transaction(
      "comment" in sent ? recordSent(db, messageId, prepared, sent.comment, now) : recordFailure(db, messageId, prepared, sent.error, now),
    );
  });

/** A board reply's own copy on GitHub, where changes to it are still sent. */
export const mirrorTarget = (db: Db, messageId: string) =>
  Effect.gen(function* () {
    const copy = yield* db.first<{ repo: string; external_id: number; revision: number }>(
      `SELECT c.repo, c.external_id, m.revision FROM sync_copies c JOIN messages m ON m.id = c.message_id
       WHERE c.message_id = ? AND c.provider = 'github' AND c.kind = 'comment' AND m.author NOT LIKE 'github:%'`,
      messageId,
    );
    if (!copy || !(yield* repoRow(db, copy.repo))?.send_replies) return undefined;
    return copy;
  });

/**
 * Change a board reply's copy on GitHub after an edit or delete, best
 * effort: a failure is logged and the copy stays as it was.
 */
export const mirrorChange = (db: Db, via: Via, messageId: string, change: "edit" | "delete") =>
  Effect.gen(function* () {
    const target = yield* db.transaction(
      Effect.gen(function* () {
        const copy = yield* mirrorTarget(db, messageId);
        if (!copy) return undefined;
        return { ...copy, body: change === "edit" ? yield* outboundBody(db, messageId) : "" };
      }),
    );
    if (!target) return;
    const path = `/repos/${target.repo}/issues/comments/${target.external_id}`;
    yield* (change === "delete" ? githubApi(via, "DELETE", path) : githubApi(via, "PATCH", path, { body: target.body })).pipe(
      Effect.catch((error) => Effect.logWarning(`Couldn't ${change} the GitHub copy of ${messageId}: ${error.message}`)),
    );
  }).pipe(Effect.orDie);

/** A workflow that should have settled a reply by now. */
const STALE_MS = 30 * 60 * 1000;

/** Hand replies whose workflow never ran, or stopped, back to `claimFreshSends`. Runs in a transaction. */
export const releaseStaleSends = (db: Db, now: number) =>
  db.run(
    "UPDATE sync_outbox SET started_at = NULL WHERE status IN ('pending', 'sending') AND started_at <= ? AND next_at <= ?",
    now - STALE_MS,
    now,
  );
