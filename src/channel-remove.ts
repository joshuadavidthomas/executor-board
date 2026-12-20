/**
 * Removing a channel. The spec has no channel deletion; this is the board's
 * own. Only an empty channel goes: every message deleted (tombstones are
 * fine), no channels under it, and no open task in it. Then everything tied
 * to the channel goes with it, in one transaction; its attachments' bytes are
 * removed from the file system after that commits. A channel a GitHub
 * repository syncs into stays until the repository is unlinked.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import { partPathsOf } from "./files.ts";

const FINISHED_SQL = "('completed', 'failed', 'canceled')";

/** SQL for the ids of every message in the channel bound to the next `?`. */
const MESSAGES_IN = "(SELECT id FROM messages WHERE channel = ?)";
/** SQL for the ids of every task in the channel bound to the next `?`. */
const TASKS_IN = "(SELECT id FROM tasks WHERE channel = ?)";

const list = (items: string[], max = 5) =>
  items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} and ${items.length - max} more`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Fail with `code` when the query names anything, with the message `say` writes for them. */
const refuseIf = (db: Db, code: string, say: (named: string) => string, query: string, ...bindings: string[]) =>
  Effect.flatMap(db.all<{ name: string }>(query, ...bindings), (rows) =>
    rows.length ? Effect.fail(boardError(code, say(list(rows.map((r) => r.name))))) : Effect.void,
  );

const requireEmpty = (db: Db, path: string) =>
  Effect.gen(function* () {
    const live = yield* db.one<{ messages: number; threads: number }>(
      "SELECT COUNT(*) AS messages, COUNT(DISTINCT COALESCE(re, id)) AS threads FROM messages WHERE channel = ? AND deleted_at IS NULL",
      path,
    );
    if (live.messages === 0) return;
    return yield* boardError(
      "channel_not_empty",
      `#${path} still has ${plural(live.messages, "live message")} in ${plural(live.threads, "thread")}. Delete them first with remove (as someone who manages the channel, you can delete anyone's), then remove the channel.`,
    );
  });

/** Fail unless the channel may go: each refusal says what to do first. */
export const requireRemovable = (db: Db, path: string): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    yield* refuseIf(
      db,
      "channel_synced",
      (named) => `GitHub syncs into #${path}: ${named}. Unlink it with sync.unlink, or link it to another channel, then remove #${path}.`,
      "SELECT repo AS name FROM sync_repos WHERE pulls_channel = ? OR issues_channel = ? ORDER BY repo",
      path,
      path,
    );
    yield* refuseIf(
      db,
      "channel_has_children",
      (named) => `#${path} has channels under it: ${named}. Remove those first, then remove #${path}.`,
      "SELECT '#' || path AS name FROM channels WHERE path >= ? AND path < ? ORDER BY path",
      `${path}/`,
      `${path}0`,
    );
    yield* requireEmpty(db, path);
    yield* refuseIf(
      db,
      "open_tasks",
      (named) => `#${path} has open tasks: ${named}. Cancel them with tasks.cancel first, then remove the channel.`,
      `SELECT id || ' (' || state || ')' AS name FROM tasks WHERE channel = ? AND state NOT IN ${FINISHED_SQL} ORDER BY created_at`,
      path,
    );
    // A task elsewhere that still waits on one here would lose its prerequisite and never move.
    yield* refuseIf(
      db,
      "task_dependents",
      (named) => `Open tasks in other channels wait on unfinished tasks in #${path}: ${named}. Change their prerequisites with tasks.needs, or cancel them, first.`,
      `SELECT DISTINCT t.id || ' in #' || t.channel AS name FROM task_needs n JOIN tasks t ON t.id = n.task_id JOIN tasks p ON p.id = n.needs_id
       WHERE p.channel = ? AND t.channel != ? AND p.state != 'completed' AND t.state NOT IN ${FINISHED_SQL} ORDER BY name`,
      path,
      path,
    );
  });

const countRemoved = (db: Db, path: string) =>
  Effect.gen(function* () {
    const count = (query: string) => Effect.map(db.one<{ n: number }>(query, path), (r) => r.n);
    return {
      threads: yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = ? AND re IS NULL"),
      messages: yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = ?"),
      tasks: yield* count("SELECT COUNT(*) AS n FROM tasks WHERE channel = ?"),
      files: yield* count(`SELECT COUNT(*) AS n FROM files WHERE message_id IN ${MESSAGES_IN}`),
    };
  });

/**
 * Delete every row tied to the channel, in the caller's transaction; returns
 * what went and the attachment parts to remove from the file system after it
 * commits.
 */
export const purgeChannel = (db: Db, path: string) =>
  Effect.gen(function* () {
    const removed = yield* countRemoved(db, path);
    const parts = yield* partPathsOf(db, `message_id IN ${MESSAGES_IN}`, path);
    const run = (query: string, times = 1) => db.run(query, ...Array<string>(times).fill(path));

    // Rows tied to the channel's messages. Deleted messages' attachments too:
    // a tombstone keeps them, but the channel is going.
    yield* run(`DELETE FROM file_parts WHERE file_id IN (SELECT id FROM files WHERE message_id IN ${MESSAGES_IN})`);
    for (const table of ["files", "labels", "reactions", "mentions", "message_risk", "sync_copies", "sync_outbox"]) {
      yield* run(`DELETE FROM ${table} WHERE message_id IN ${MESSAGES_IN}`);
    }

    // Tasks, both sides of their prerequisites, approvals and plans that made them.
    yield* run(`DELETE FROM task_needs WHERE task_id IN ${TASKS_IN} OR needs_id IN ${TASKS_IN}`, 2);
    yield* run(`DELETE FROM task_approvals WHERE task_id IN ${TASKS_IN}`);
    yield* run(`DELETE FROM task_plans WHERE EXISTS (SELECT 1 FROM json_each(task_plans.task_ids) j WHERE j.value IN ${TASKS_IN})`);
    yield* run("DELETE FROM tasks WHERE channel = ?");

    // Inboxes: items and their change log, and follows of the channel and its threads.
    yield* run(`DELETE FROM inbox_changes WHERE item IN ${MESSAGES_IN}`);
    yield* run("DELETE FROM inbox_items WHERE channel = ?");
    yield* run(`DELETE FROM follows WHERE (kind = 'channel' AND target = ?) OR (kind = 'thread' AND target IN ${MESSAGES_IN})`, 2);

    // The channel's events: with the channel's own private scope gone they would
    // read as public. Changes to a subtree scope (`path/`) stay with the scope.
    yield* run("DELETE FROM events WHERE channel = ? AND COALESCE(json_extract(payload, '$.scope'), ?) = ?", 3);

    // Policies on exactly this channel. Subtree scopes (`path/`) and `/` cover others.
    for (const table of ["grants", "private_scopes", "risk_policies", "approval_policies"]) yield* run(`DELETE FROM ${table} WHERE scope = ?`);

    yield* run("DELETE FROM messages WHERE channel = ?");
    yield* run("DELETE FROM channels WHERE path = ?");
    return { removed, parts };
  });
