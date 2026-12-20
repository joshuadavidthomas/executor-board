/** Changing your inbox: mark, snooze, unsnooze, remove, add. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { transactAs, type WriteAs } from "../acting.ts";
import { requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, pure, type BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { headMessageSeq, recordChange } from "../inbox/deliver.ts";
import { findItem, itemOut, type ItemRow } from "../inbox/items.ts";
import { CLEAR_RETURNED_SQL, parseUntil } from "../inbox/state.ts";
import { described } from "../shapes.ts";
import { InboxItem, InboxRemoved } from "../shapes/inbox.ts";
import { WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;
const ItemId = described(Schema.String, "A message id: the thread's first message for the whole item, or a reply");

const itemTool = <N extends string, F extends Schema.Struct.Fields>(name: N, description: string, fields: F) =>
  Tool.make(name, {
    description,
    parameters: Schema.Struct({ id: ItemId, ...fields, ...WriteAsFields }),
    success: InboxItem,
    failure: BoardFailure,
  });

export const Mark = itemTool(
  "inbox.mark",
  "Mark an inbox item read: with the thread's first message, the whole item; with a reply, up to that reply. With `unread: true`, unread from that message on.",
  { unread: opt(Schema.Boolean) },
);
export const Snooze = itemTool(
  "inbox.snooze",
  "Hide an inbox item until a time, or until something arrives in its thread, whichever comes first. It then returns to the top as unread.",
  { until: described(Schema.String, "A duration such as `30m`, `3h` or `1d`, or an ISO time") },
);
export const Unsnooze = itemTool("inbox.unsnooze", "Bring a snoozed inbox item back now.", {});
export const Add = itemTool(
  "inbox.add",
  "Put a thread in your inbox to come back to (by its first message), or one reply as an item of its own. Adding follows nothing, so the item counts only its own message until you follow the thread.",
  {},
);
export const Remove = Tool.make("inbox.remove", {
  description:
    "Take an item out of your inbox. The thread stays followed, so its next message brings the item back; to stop that, unfollow it.",
  parameters: Schema.Struct({ id: ItemId, ...WriteAsFields }),
  success: InboxRemoved,
  failure: BoardFailure,
});

/** Run `work` on an item in your inbox, inside one transaction, then return the item, logging `change`. */
const withItem = (
  db: Db,
  input: WriteAs & { id: string },
  change: (actor: Actor, item: ItemRow, now: number) => Effect.Effect<string, BoardError>,
) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const item = yield* findItem(db, actor.id, input.id);
      yield* recordChange(db, actor.id, item.item, yield* change(actor, item, now), true, now);
      return yield* itemOut(db, actor.id, item.item, now);
    }),
  );

/** Unread from this message on, even one from before the item arrived. Marking a task's thread unread from its start brings the task back too. */
const markUnread = (db: Db, actor: Actor, item: ItemRow, msg: { id: string; posted_seq: number }) =>
  Effect.gen(function* () {
    let unreadTask: string | null = null;
    if (msg.id === item.thread && (JSON.parse(item.reasons) as string[]).includes("task")) {
      const task = yield* db.first<{ assignee: string | null }>("SELECT assignee FROM tasks WHERE id = ?", item.thread);
      if (task) unreadTask = task.assignee === actor.id ? "assigned" : "ready";
    }
    yield* db.run(
      `UPDATE inbox_items SET read_upto_seq = ?, arrived_from_seq = MIN(arrived_from_seq, ?), unread_task = COALESCE(?, unread_task)
       WHERE actor = ? AND item = ?`,
      msg.posted_seq - 1,
      msg.posted_seq,
      unreadTask,
      actor.id,
      item.item,
    );
  });

const markRead = (db: Db, actor: Actor, item: ItemRow, msg: { id: string; posted_seq: number }, now: number) =>
  Effect.gen(function* () {
    const upto =
      msg.id === item.thread
        ? (yield* db.one<{ seq: number }>("SELECT MAX(posted_seq) AS seq FROM messages WHERE id = ? OR re = ?", item.thread, item.thread)).seq
        : msg.posted_seq;
    yield* db.run(
      `UPDATE inbox_items SET read_upto_seq = ?, unread_task = NULL, ${CLEAR_RETURNED_SQL} WHERE actor = ? AND item = ?`,
      upto,
      now,
      actor.id,
      item.item,
    );
  });

export const mark = (db: Db, input: Tool.Parameters<typeof Mark>) =>
  withItem(db, input, (actor, item, now) =>
    Effect.gen(function* () {
      const msg = yield* getMessageRow(db, input.id);
      if (input.unread) yield* markUnread(db, actor, item, msg);
      else yield* markRead(db, actor, item, msg, now);
      return input.unread ? "unread" : "read";
    }),
  );

export const snooze = (db: Db, input: Tool.Parameters<typeof Snooze>) =>
  withItem(db, input, (actor, item, now) =>
    Effect.gen(function* () {
      const until = yield* pure(() => parseUntil(input.until, now));
      yield* db.run("UPDATE inbox_items SET snoozed_until = ? WHERE actor = ? AND item = ?", until, actor.id, item.item);
      return "snoozed";
    }),
  );

export const unsnooze = (db: Db, input: Tool.Parameters<typeof Unsnooze>) =>
  withItem(db, input, (actor, item, now) =>
    Effect.as(db.run("UPDATE inbox_items SET snoozed_until = NULL, sort_at = ? WHERE actor = ? AND item = ?", now, actor.id, item.item), "unsnoozed"),
  );

export const remove = (db: Db, input: Tool.Parameters<typeof Remove>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const item = yield* Effect.option(findItem(db, actor.id, input.id));
      if (item._tag === "None") return { removed: false };
      yield* db.run("DELETE FROM inbox_items WHERE actor = ? AND item = ?", actor.id, item.value.item);
      yield* recordChange(db, actor.id, item.value.item, "removed", true, now);
      return { removed: true };
    }),
  );

export const add = (db: Db, input: Tool.Parameters<typeof Add>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const msg = yield* getMessageRow(db, input.id);
      yield* requireAccess(db, actor, msg.channel, "read");
      const head = yield* headMessageSeq(db);
      const existing = (yield* db.first("SELECT 1 FROM inbox_items WHERE actor = ? AND item = ?", actor.id, msg.id)) !== undefined;
      if (existing) {
        yield* db.run(
          `UPDATE inbox_items SET reasons = (SELECT json_group_array(DISTINCT value) FROM (
             SELECT value FROM json_each(reasons) UNION SELECT 'added')), sort_at = ?, snoozed_until = NULL
           WHERE actor = ? AND item = ?`,
          now,
          actor.id,
          msg.id,
        );
      } else {
        yield* db.run(
          `INSERT INTO inbox_items (actor, item, thread, channel, reasons, arrived_from_seq, read_upto_seq, sort_at, created_at)
           VALUES (?, ?, ?, ?, '["added"]', ?, ?, ?, ?)`,
          actor.id,
          msg.id,
          msg.re ?? msg.id,
          msg.channel,
          head + 1,
          head,
          now,
          now,
        );
      }
      yield* recordChange(db, actor.id, msg.id, "added", true, now);
      return yield* itemOut(db, actor.id, msg.id, now);
    }),
  );
