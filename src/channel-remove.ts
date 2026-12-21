/**
 * Removing a channel. The spec has no channel deletion; this is the board's
 * own, and it works like Django admin's delete: a manager sees what goes with
 * the channel (its messages, its tasks open or finished, its files, and every
 * channel under it), confirms, and all of it goes in one transaction; the
 * attachments' bytes are removed from the file system after that commits.
 *
 * What ties the channel to the rest of the board is protected instead, and
 * refuses the removal until it's settled: a GitHub repository that syncs into
 * it, an open task elsewhere waiting on an unfinished one in it, and a channel
 * under it the remover doesn't manage.
 */
import { Effect } from "effect";
import { can, type Access } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import { partPathsOf } from "./files.ts";

const FINISHED_SQL = "('completed', 'failed', 'canceled')";

/** SQL for the ids of every message in the channel bound to the next `?`. */
const MESSAGES_IN = "(SELECT id FROM messages WHERE channel = ?)";
/** SQL for the ids of every task in the channel bound to the next `?`. */
const TASKS_IN = "(SELECT id FROM tasks WHERE channel = ?)";
/** SQL for the channel bound to the next `?` and every channel under it (3 bindings: `subtree(path)`). */
const SUBTREE = "(SELECT path FROM channels WHERE path = ? OR (path >= ? AND path < ?))";
const subtree = (path: string) => [path, `${path}/`, `${path}0`];

const list = (items: string[], max = 5) =>
  items.length > max
    ? `${items.slice(0, max).join(", ")} and ${items.length - max} more`
    : items.length > 1
      ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
      : (items[0] ?? "");

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What keeps a channel from going until it's settled, and what to do about it. */
export type Protected = { code: string; message: string };

/** What removing a channel takes with it, and what protects it. */
export type Removal = {
  path: string;
  /** Channels under it, which go too. */
  children: string[];
  /** Live threads and messages (tombstones go too, uncounted). */
  threads: number;
  messages: number;
  /** Tasks of every state, and how many of those aren't finished. */
  tasks: number;
  openTasks: number;
  files: number;
  protected: Protected[];
};

const names = (db: Db, query: string, ...bindings: string[]) =>
  Effect.map(db.all<{ name: string }>(query, ...bindings), (rows) => rows.map((r) => r.name));

/** What goes with the channel and what protects it, as `access` sees it. */
export const planRemoval = (db: Db, access: Access, path: string): Effect.Effect<Removal> =>
  Effect.gen(function* () {
    const tree = subtree(path);
    const children = yield* names(db, "SELECT path AS name FROM channels WHERE path >= ? AND path < ? ORDER BY path", `${path}/`, `${path}0`);
    const count = (query: string) => Effect.map(db.one<{ n: number }>(query, ...tree), (r) => r.n);
    const live = `channel IN ${SUBTREE} AND deleted_at IS NULL`;
    const isProtected: Protected[] = [];

    const unmanaged = children.filter((c) => !can(access, c, "manage"));
    if (unmanaged.length) {
      const seen = unmanaged.filter((c) => can(access, c, "read"));
      const unseen = unmanaged.length - seen.length;
      const named = [...seen.map((c) => `#${c}`), ...(unseen ? [plural(unseen, "private channel")] : [])];
      isProtected.push({
        code: "channel_has_children",
        message: `#${path} has channels under it you don't manage: ${list(named)}. Someone who manages them has to remove them, or grant you manage there, first.`,
      });
    }
    const synced = yield* names(
      db,
      `SELECT DISTINCT repo || ' into #' || CASE WHEN pulls_channel IN ${SUBTREE} THEN pulls_channel ELSE issues_channel END AS name
       FROM sync_repos WHERE pulls_channel IN ${SUBTREE} OR issues_channel IN ${SUBTREE} ORDER BY name`,
      ...tree, ...tree, ...tree,
    );
    if (synced.length) {
      isProtected.push({
        code: "channel_synced",
        message: `GitHub syncs ${list(synced)}. Unlink it with sync.unlink (GitHub sync on the page), or link it to another channel, first.`,
      });
    }
    // A task elsewhere that still waits on one here would lose its prerequisite and never move.
    const dependents = yield* names(
      db,
      `SELECT DISTINCT t.id || ' in #' || t.channel AS name FROM task_needs n JOIN tasks t ON t.id = n.task_id JOIN tasks p ON p.id = n.needs_id
       WHERE p.channel IN ${SUBTREE} AND t.channel NOT IN ${SUBTREE} AND p.state != 'completed' AND t.state NOT IN ${FINISHED_SQL} ORDER BY name`,
      ...tree, ...tree,
    );
    if (dependents.length) {
      isProtected.push({
        code: "task_dependents",
        message: `Open tasks in other channels wait on unfinished tasks in #${path}: ${list(dependents)}. Change their prerequisites with tasks.needs, or cancel them, first.`,
      });
    }

    return {
      path,
      children,
      threads: yield* count(`SELECT COUNT(*) AS n FROM messages WHERE ${live} AND re IS NULL`),
      messages: yield* count(`SELECT COUNT(*) AS n FROM messages WHERE ${live}`),
      tasks: yield* count(`SELECT COUNT(*) AS n FROM tasks WHERE channel IN ${SUBTREE}`),
      openTasks: yield* count(`SELECT COUNT(*) AS n FROM tasks WHERE channel IN ${SUBTREE} AND state NOT IN ${FINISHED_SQL}`),
      files: yield* count(`SELECT COUNT(*) AS n FROM files WHERE message_id IN (SELECT id FROM messages WHERE channel IN ${SUBTREE})`),
      protected: isProtected,
    };
  });

/** Fail with the first protection, if any: each says what to settle first. */
export const requireUnprotected = (removal: Removal): Effect.Effect<void, BoardError> => {
  const first = removal.protected[0];
  return first ? Effect.fail(boardError(first.code, first.message)) : Effect.void;
};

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

    // Pending and past schedules in this channel.
    yield* run("DELETE FROM schedules WHERE channel = ?");

    // Policies on exactly this channel. Subtree scopes (`path/`) and `/` cover others.
    for (const table of ["grants", "private_scopes", "risk_policies", "approval_policies"]) yield* run(`DELETE FROM ${table} WHERE scope = ?`);

    yield* run("DELETE FROM messages WHERE channel = ?");
    yield* run("DELETE FROM channels WHERE path = ?");
    return { removed, parts };
  });
