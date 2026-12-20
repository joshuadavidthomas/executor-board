import { mutation, object, string, type SqlReader } from "apps";
import { always } from "apps/operations/approval";
import { requireAccess } from "./access.js";
import { appendEvent, encodeCursor, validateChannel } from "./board.js";
import { As, transactAs, type M } from "./common.js";
import { BoardError } from "./errors.js";
import type { Actor } from "./identity.js";
import { ChannelRemoved } from "./schema.js";

// Removing a channel. The spec has no channel deletion; this is the board's
// own. Only an empty channel goes: every message deleted (tombstones are fine),
// no channels under it, no GitHub repository syncing into it, and no open task
// in it. Then everything tied to the channel goes with it, in one transaction.

const FINISHED_SQL = "('completed', 'failed', 'canceled')";

/** SQL for the ids of every message in the channel bound to the next `?`. */
const MESSAGES_IN = "(SELECT id FROM messages WHERE channel = ?)";
/** SQL for the ids of every task in the channel bound to the next `?`. */
const TASKS_IN = "(SELECT id FROM tasks WHERE channel = ?)";

const list = (items: string[], max = 5) =>
  items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} and ${items.length - max} more`;

/** The `name` column of a query's rows. */
const names = (sql: SqlReader, query: string, ...bindings: string[]) =>
  sql.exec<{ name: string }>(query, ...bindings).toArray().map((r) => r.name);

/** Throw `code` when `items` isn't empty, with the message `say` writes for them. */
function refuseIf(code: string, items: string[], say: (named: string) => string) {
  if (items.length) throw new BoardError(code, say(list(items)));
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Throw unless the channel may go: each refusal says what to do first. */
function requireRemovable(sql: SqlReader, path: string) {
  refuseIf(
    "channel_has_children",
    names(sql, "SELECT '#' || path AS name FROM channels WHERE path >= ? AND path < ? ORDER BY path", `${path}/`, `${path}0`),
    (named) => `#${path} has channels under it: ${named}. Remove those first, then remove #${path}.`,
  );
  refuseIf(
    "channel_synced",
    names(sql, "SELECT repo AS name FROM sync_repos WHERE pulls_channel = ? OR issues_channel = ? ORDER BY repo", path, path),
    (named) => `GitHub sync maps ${named} into #${path}. Unlink it with sync.unlink (or relink it to another channel) first.`,
  );
  const live = sql
    .exec<{ messages: number; threads: number }>(
      "SELECT COUNT(*) AS messages, COUNT(DISTINCT COALESCE(re, id)) AS threads FROM messages WHERE channel = ? AND deleted_at IS NULL",
      path,
    )
    .one();
  if (live.messages > 0) {
    throw new BoardError(
      "channel_not_empty",
      `#${path} still has ${plural(live.messages, "live message")} in ${plural(live.threads, "thread")}. Delete them first with remove (as someone who manages the channel, you can delete anyone's), then remove the channel.`,
    );
  }
  refuseIf(
    "open_tasks",
    names(sql, `SELECT id || ' (' || state || ')' AS name FROM tasks WHERE channel = ? AND state NOT IN ${FINISHED_SQL} ORDER BY created_at`, path),
    (named) => `#${path} has open tasks: ${named}. Cancel them with tasks.cancel first, then remove the channel.`,
  );
  // A task elsewhere that still waits on one here would lose its prerequisite and never move.
  refuseIf(
    "task_dependents",
    names(
      sql,
      `SELECT DISTINCT t.id || ' in #' || t.channel AS name FROM task_needs n JOIN tasks t ON t.id = n.task_id JOIN tasks p ON p.id = n.needs_id
       WHERE p.channel = ? AND t.channel != ? AND p.state != 'completed' AND t.state NOT IN ${FINISHED_SQL} ORDER BY name`,
      path,
      path,
    ),
    (named) => `Open tasks in other channels wait on unfinished tasks in #${path}: ${named}. Change their prerequisites with tasks.needs, or cancel them, first.`,
  );
}

/** Delete every row tied to the channel; returns what went. Runs in the caller's transaction. */
function purgeChannel(sql: SqlReader, path: string) {
  const count = (query: string) => sql.exec<{ n: number }>(query, path).one().n;
  const removed = {
    threads: count("SELECT COUNT(*) AS n FROM messages WHERE channel = ? AND re IS NULL"),
    messages: count("SELECT COUNT(*) AS n FROM messages WHERE channel = ?"),
    tasks: count("SELECT COUNT(*) AS n FROM tasks WHERE channel = ?"),
    files: count(`SELECT COUNT(*) AS n FROM files WHERE message_id IN ${MESSAGES_IN}`),
  };
  const run = (query: string, times = 1) => sql.exec(query, ...Array<string>(times).fill(path));

  // Rows tied to the channel's messages. Deleted messages' attachments too:
  // a tombstone keeps them, but the channel is going.
  run(`DELETE FROM file_parts WHERE file_id IN (SELECT id FROM files WHERE message_id IN ${MESSAGES_IN})`);
  for (const table of ["files", "labels", "reactions", "mentions", "sync_copies", "sync_outbox", "message_risk"]) {
    run(`DELETE FROM ${table} WHERE message_id IN ${MESSAGES_IN}`);
  }

  // Tasks, both sides of their prerequisites, approvals and plans that made them.
  run(`DELETE FROM task_needs WHERE task_id IN ${TASKS_IN} OR needs_id IN ${TASKS_IN}`, 2);
  run(`DELETE FROM task_approvals WHERE task_id IN ${TASKS_IN}`);
  run(`DELETE FROM task_plans WHERE EXISTS (SELECT 1 FROM json_each(task_plans.task_ids) j WHERE j.value IN ${TASKS_IN})`);
  run("DELETE FROM tasks WHERE channel = ?");

  // Inboxes: items and their change log, and follows of the channel and its threads.
  run(`DELETE FROM inbox_changes WHERE item IN ${MESSAGES_IN}`);
  run("DELETE FROM inbox_items WHERE channel = ?");
  run(`DELETE FROM follows WHERE (kind = 'channel' AND target = ?) OR (kind = 'thread' AND target IN ${MESSAGES_IN})`, 2);

  // The channel's events: its payloads hold labels, results, notes, grantees and
  // repositories, and with the channel's own private scope gone they would read as
  // public. Changes to a subtree scope (`path/`) are logged on this channel too,
  // and stay with the scope.
  run("DELETE FROM events WHERE channel = ? AND COALESCE(json_extract(payload, '$.scope'), ?) = ?", 3);

  // Policies on exactly this channel. Subtree scopes (`path/`) and `/` cover others.
  for (const table of ["grants", "private_scopes", "risk_policies", "approval_policies"]) run(`DELETE FROM ${table} WHERE scope = ?`);

  run("DELETE FROM messages WHERE channel = ?");
  run("DELETE FROM channels WHERE path = ?");
  return removed;
}

function removeIn(sql: SqlReader, actor: Actor, raw: string) {
  if (actor.profile !== null) {
    throw new BoardError("remover_profile", "Removing a channel is a member's action: call channels.remove as yourself, without `as`.");
  }
  const path = validateChannel(raw);
  // Checked before existence, so only managers learn whether a channel exists.
  requireAccess(sql, actor, path, "manage");
  if (sql.exec("SELECT 1 FROM channels WHERE path = ?", path).toArray().length === 0) {
    throw new BoardError("channel_not_found", `No channel #${path}. channels.list shows the channels you can read.`);
  }
  requireRemovable(sql, path);
  const removed = purgeChannel(sql, path);
  const seq = appendEvent(sql, { type: "channel.removed", actor, channel: path, payload: { path, ...removed } });
  return { path, removed, cursor: encodeCursor(seq) };
}

export const removeChannel = mutation(
  {
    description:
      "Remove an empty channel for good, with everything tied to it: tombstones, deleted messages' files, finished tasks, inbox items, follows, and the grants, privacy and policies set on exactly this channel (grants on a subtree such as `www/` or on `/` stay). Takes `manage` there, called as yourself (not `as` a profile). Refused while it has a live message (`channel_not_empty`: delete them first), channels under it (`channel_has_children`), a GitHub repository synced into it (`channel_synced`: unlink first), a task that isn't completed, failed or canceled (`open_tasks`), or an open task elsewhere waiting on an unfinished one here (`task_dependents`). Logs `channel.removed`. A channel with the same path can be created again afterwards, and starts empty.",
    input: object({ channel: string({ description: "The channel's path, such as `dev` or `www/old`" }), as: As }),
    output: ChannelRemoved,
    // Removal can't be undone. Whether a person answers depends on the caller's connection; manage and as-yourself are the real checks.
    approval: always(),
  },
  async (ctx: M, input) => transactAs(ctx, input.as, (sql, actor) => removeIn(sql, actor, input.channel)),
);
