/**
 * Follows, and delivering messages and tasks to the inboxes they reach. Runs
 * inside the writing transaction.
 */
import { Effect } from "effect";
import { can, loadAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { isProfileId, type Actor } from "../identity.ts";
import { wakeDeferred } from "../risk/queue.ts";
import { CLEAR_RETURNED_SQL } from "./state.ts";

export type FollowKind = "channel" | "thread";

/** Log a change to an actor's inbox; `self` marks the actor's own changes, which don't end its wait. */
export const recordChange = (db: Db, actor: string, item: string, change: string, self: boolean, now: number) =>
  db.run(
    "INSERT INTO inbox_changes (actor, item, change, self, created_at) VALUES (?, ?, ?, ?, ?)",
    actor,
    item,
    change,
    self ? 1 : 0,
    now,
  );

/** Follow a channel or thread, unmuting it; a muted follow takes the new reason. */
export const followRow = (db: Db, actor: string, kind: FollowKind, target: string, how: string, now: number) =>
  db.run(
    `INSERT INTO follows (actor, kind, target, how, muted, created_at) VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT (actor, kind, target) DO UPDATE SET muted = 0,
       how = CASE WHEN follows.muted = 1 THEN excluded.how ELSE follows.how END,
       created_at = CASE WHEN follows.muted = 1 THEN excluded.created_at ELSE follows.created_at END`,
    actor,
    kind,
    target,
    how,
    now,
  );

/** Actors following this thread, or its channel (directly or by subtree), excluding muted threads. */
const followers = (db: Db, thread: string, channel: string) =>
  Effect.gen(function* () {
    const threadRows = yield* db.all<{ actor: string }>(
      "SELECT actor FROM follows WHERE kind = 'thread' AND target = ? AND muted = 0",
      thread,
    );
    const channelRows = yield* db.all<{ actor: string }>(
      `SELECT f.actor FROM follows f
       WHERE f.kind = 'channel'
         AND (f.target = ? OR (substr(f.target, -1) = '/' AND
              (? = substr(f.target, 1, length(f.target) - 1) OR substr(?, 1, length(f.target)) = f.target)))
         AND NOT EXISTS (SELECT 1 FROM follows m WHERE m.actor = f.actor AND m.kind = 'thread' AND m.target = ? AND m.muted = 1)`,
      channel,
      channel,
      channel,
      thread,
    );
    return { thread: threadRows.map((r) => r.actor), channel: channelRows.map((r) => r.actor) };
  });

/** The newest message's place in the log, so an item made now counts only what comes after. */
export const headMessageSeq = (db: Db) =>
  Effect.map(db.one<{ seq: number }>("SELECT COALESCE(MAX(posted_seq), 0) AS seq FROM messages"), (r) => r.seq);

type Arrival = { item: string; thread: string; channel: string; reasons: string[]; seq?: number; message?: string; task?: string };

/** Put an arrival in an actor's inbox, or bump the item it's in. Inboxes only collect channels the actor can read. */
const upsertItem = (db: Db, actor: string, arrival: Arrival, now: number) =>
  Effect.gen(function* () {
    if (!can(yield* loadAccess(db, actor), arrival.channel, "read")) return;
    const existing = yield* db.first<{ reasons: string }>("SELECT reasons FROM inbox_items WHERE actor = ? AND item = ?", actor, arrival.item);
    if (existing) {
      const reasons = [...new Set([...(JSON.parse(existing.reasons) as string[]), ...arrival.reasons])];
      yield* db.run(
        `UPDATE inbox_items SET reasons = ?, last_message = COALESCE(?, last_message), sort_at = ?, snoozed_until = NULL,
           unread_task = COALESCE(?, unread_task)
         WHERE actor = ? AND item = ?`,
        JSON.stringify(reasons),
        arrival.message ?? null,
        now,
        arrival.task ?? null,
        actor,
        arrival.item,
      );
    } else {
      // A message that arrives is unread; a task alone counts no messages.
      const from = arrival.seq ?? (yield* headMessageSeq(db)) + 1;
      yield* db.run(
        `INSERT INTO inbox_items (actor, item, thread, channel, reasons, arrived_from_seq, read_upto_seq, unread_task,
           last_message, sort_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        actor,
        arrival.item,
        arrival.thread,
        arrival.channel,
        JSON.stringify(arrival.reasons),
        from,
        from - 1,
        arrival.task ?? null,
        arrival.message ?? null,
        now,
        now,
      );
    }
    yield* recordChange(db, actor, arrival.item, "arrived", false, now);
  });

export type Delivery = {
  id: string;
  thread: string;
  channel: string;
  author: string;
  seq: number;
  mentioned: string[];
  /**
   * Reaches members' own inboxes but no profile's: GitHub content that wasn't
   * trusted when it arrived (phase 5), or a message whose wake waits on its
   * risk score where risk is enforced.
   */
  quarantine?: boolean;
  /** Only the profiles' inboxes a `quarantine`d delivery skipped: a held message a low score released. */
  profilesOnly?: boolean;
};

/** Who a message reaches, and why: followers of its thread and channel, and those it mentions who can read it. */
const recipients = (db: Db, message: Delivery) =>
  Effect.gen(function* () {
    const reasons = new Map<string, Set<string>>();
    const add = (actor: string, reason: string) => {
      if (actor === message.author || (message.quarantine && isProfileId(actor))) return;
      if (message.profilesOnly && !isProfileId(actor)) return;
      reasons.set(actor, (reasons.get(actor) ?? new Set()).add(reason));
    };
    const f = yield* followers(db, message.thread, message.channel);
    for (const actor of f.thread) add(actor, "thread");
    for (const actor of f.channel) add(actor, "channel");
    const mentioned: string[] = [];
    for (const actor of message.mentioned) {
      // Mentions in a channel the actor can't read don't arrive, and don't follow.
      if (actor === message.author || !can(yield* loadAccess(db, actor), message.channel, "read")) continue;
      add(actor, "mention");
      mentioned.push(actor);
    }
    return { reasons, mentioned };
  });

/**
 * Deliver a new message to every inbox it reaches. The author follows the
 * thread and reads its own item up to this message; its own messages never
 * arrive in its own inbox. A profile's inbox is one whose actor id is
 * `<principal>+<profile>` (`isProfileId`), since agents act as profiles.
 */
export const deliverMessage = (db: Db, message: Delivery, now: number) =>
  Effect.gen(function* () {
    const { reasons, mentioned } = yield* recipients(db, message);
    if (!message.profilesOnly) {
      for (const actor of mentioned) yield* followRow(db, actor, "thread", message.thread, "mentioned", now);
    }
    for (const [actor, why] of reasons) {
      const arrival = { item: message.thread, thread: message.thread, channel: message.channel, reasons: [...why], seq: message.seq, message: message.id };
      yield* upsertItem(db, actor, arrival, now);
    }
    if (message.profilesOnly) return;
    yield* followRow(db, message.author, "thread", message.thread, "posted", now);
    // Replying reads your item up to your reply, including a snooze that ran out.
    yield* db.run(
      `UPDATE inbox_items SET read_upto_seq = MAX(read_upto_seq, ?), unread_task = NULL, ${CLEAR_RETURNED_SQL}
       WHERE actor = ? AND item = ?`,
      message.seq,
      now,
      message.author,
      message.thread,
    );
  });

/**
 * A task reaches an inbox when it is assigned to an actor, or when the last
 * task it waited for completes (then also its thread's and channel's
 * followers). Tasks you assign to yourself don't arrive. A task whose root
 * waits on its risk score reaches no profile until a low score releases it.
 */
export const deliverTask = (
  db: Db,
  task: { id: string; channel: string; assignee: string | null },
  change: "assigned" | "ready",
  causedBy: Pick<Actor, "id">,
  now: number,
) =>
  Effect.gen(function* () {
    const to = new Set<string>();
    if (task.assignee) to.add(task.assignee);
    if (change === "ready") {
      const f = yield* followers(db, task.id, task.channel);
      for (const actor of [...f.thread, ...f.channel]) to.add(actor);
    }
    to.delete(causedBy.id);
    const held = yield* wakeDeferred(db, task.id);
    for (const actor of to) {
      if (held && isProfileId(actor)) continue;
      yield* upsertItem(db, actor, { item: task.id, thread: task.id, channel: task.channel, reasons: ["task"], task: change }, now);
    }
  });
