/** `inbox.list` and `inbox.wait`: what reached you, or one of your profiles. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs } from "../acting.ts";
import type { Db, Param } from "../db.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { inboxHead, itemsOut, listItems, requireRetained } from "../inbox/items.ts";
import { decodeInboxCursor, encodeInboxCursor, RETURNED_SQL, SHOWN_SQL, SNOOZED_SQL, UNREAD_SQL, type InboxCursor } from "../inbox/state.ts";
import { MAX_WAIT_SECONDS, poll } from "../poll.ts";
import { labelFilterSql } from "../selectors.ts";
import { described } from "../shapes.ts";
import { InboxList, InboxWait } from "../shapes/inbox.ts";
import { LabelFilters } from "./task-fields.ts";
import { UNTRUSTED } from "./text.ts";

const opt = Schema.optionalKey;

export const List = Tool.make("inbox.list", {
  description: `List your inbox: threads that mention you, tasks assigned to you, and threads and channels you follow, the item that changed last first, with unread counts. Ends with a cursor for \`inbox.wait\`. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    unread: opt(described(Schema.Boolean, "Only items with something unread")),
    read: opt(described(Schema.Boolean, "Only items with nothing unread")),
    snoozed: opt(described(Schema.Boolean, "Only snoozed items, which every other list leaves out")),
    label: LabelFilters,
    before: opt(described(Schema.String, "The `before` value of the previous page, for older items")),
    limit: opt(described(Schema.Finite, "1-500, default 50")),
    as: ReadAsField,
  }),
  success: InboxList,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Wait = Tool.make("inbox.wait", {
  description: `Block until something reaches your inbox (a message, an assigned or newly ready task, or a snoozed item returning), then return the item and the cursor to wait on from. Your own marks and snoozes don't end the wait. Inbox changes are kept for 30 days: an older cursor fails with \`cursor_expired\`; list again. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    after: opt(described(Schema.String, "An inbox cursor from `inbox.list` or a previous `inbox.wait`; omit to wait from now")),
    timeout: opt(described(Schema.Finite, `Seconds to wait, 1-${MAX_WAIT_SECONDS}, default ${MAX_WAIT_SECONDS}`)),
    as: ReadAsField,
  }),
  success: InboxWait,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

type ListInput = Tool.Parameters<typeof List>;

/** `before` as SQL: pages are ordered by (eff_sort, item), so the cursor holds both. */
const beforeClause = (before: string) =>
  pure((): { sql: string; bindings: Param[] } => {
    const match = /^ib_(\d+)(?:_(.+))?$/.exec(before);
    if (!match) throw boardError("invalid_cursor", `Not a page cursor: "${before}".`);
    const at = Number(match[1]);
    if (match[2] === undefined) return { sql: "eff_sort < ?", bindings: [at] };
    return { sql: "(eff_sort < ? OR (eff_sort = ? AND item < ?))", bindings: [at, at, match[2]] };
  });

const listFilters = (input: ListInput, now: number) =>
  Effect.gen(function* () {
    const clauses: { sql: string; bindings: Param[] }[] = [{ sql: input.snoozed ? SNOOZED_SQL : SHOWN_SQL, bindings: [now] }];
    if (input.unread) clauses.push({ sql: UNREAD_SQL, bindings: [now] });
    if (input.read) clauses.push({ sql: `NOT ${UNREAD_SQL}`, bindings: [now] });
    for (const raw of input.label ?? []) clauses.push(yield* pure(() => labelFilterSql(raw, ["items.thread"], now)));
    if (input.before) clauses.push(yield* beforeClause(input.before));
    return { where: clauses.map((c) => c.sql), bindings: clauses.flatMap((c) => c.bindings) };
  });

export const list = (db: Db, input: ListInput) =>
  readAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const { where, bindings } = yield* listFilters(input, now);
      const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 500);
      const rows = yield* listItems(db, actor.id, where, bindings, limit, now);
      const last = rows.at(-1);
      return {
        items: yield* itemsOut(db, rows, actor.id, now),
        cursor: encodeInboxCursor({ seq: yield* inboxHead(db, actor.id), snoozeAt: now, snoozeItem: "" }),
        ...(rows.length === limit && last ? { before: `ib_${last.eff_sort}_${last.item}` } : {}),
      };
    }),
  );

type WaitInput = Tool.Parameters<typeof Wait>;

/** The next change to an item the actor can still read, moving `cursor` past those it can't. */
const nextChange = (db: Db, me: string, cursor: InboxCursor, now: number) =>
  Effect.gen(function* () {
    for (;;) {
      const changes = yield* db.all<{ seq: number; item: string; change: string }>(
        "SELECT seq, item, change FROM inbox_changes WHERE actor = ? AND seq > ? AND self = 0 ORDER BY seq LIMIT 50",
        me,
        cursor.seq,
      );
      for (const change of changes) {
        cursor.seq = change.seq;
        const rows = yield* listItems(db, me, ["item = ?"], [change.item], 1, now);
        if (rows.length) return { change: change.change, item: (yield* itemsOut(db, rows, me, now))[0]!, cursor: encodeInboxCursor(cursor), timedOut: false };
      }
      if (changes.length < 50) return undefined;
    }
  });

/** A snooze that ran out after the cursor's point brings its item back, once. */
const nextReturned = (db: Db, me: string, cursor: InboxCursor, now: number) =>
  Effect.gen(function* () {
    const returned = yield* listItems(
      db,
      me,
      [RETURNED_SQL, "(snoozed_until > ? OR (snoozed_until = ? AND item > ?))"],
      [now, cursor.snoozeAt, cursor.snoozeAt, cursor.snoozeItem],
      1,
      now,
      "snoozed_until, item",
    );
    const r = returned[0];
    if (!r) return undefined;
    const next = encodeInboxCursor({ seq: cursor.seq, snoozeAt: r.snoozed_until!, snoozeItem: r.item });
    return { change: "unsnoozed", item: (yield* itemsOut(db, returned, me, now))[0]!, cursor: next, timedOut: false };
  });

/** One look for an arrival, in its own read. */
const nextArrival = (db: Db, input: WaitInput, cursor: InboxCursor) =>
  readAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      return (yield* nextChange(db, actor.id, cursor, now)) ?? (yield* nextReturned(db, actor.id, cursor, now));
    }),
  );

/**
 * Wait for something to reach the inbox: each look is its own short read,
 * and the sleeps between hold no transaction. At most 50 seconds.
 */
export const wait = (db: Db, input: WaitInput) =>
  Effect.gen(function* () {
    const cursor = yield* readAs(db, input, (actor, now) =>
      Effect.gen(function* () {
        const c = input.after
          ? yield* pure(() => decodeInboxCursor(input.after!, now))
          : { seq: yield* inboxHead(db, actor.id), snoozeAt: now, snoozeItem: "" };
        yield* requireRetained(db, actor.id, c.seq);
        return c;
      }),
    );
    const timeout = Math.min(Math.max(input.timeout ?? MAX_WAIT_SECONDS, 1), MAX_WAIT_SECONDS);
    const arrived = yield* poll(timeout, nextArrival(db, input, cursor));
    if (arrived) return arrived;
    // Nothing arrived: every change and every snooze up to now is seen.
    return yield* readAs(db, input, (actor, now) =>
      Effect.map(inboxHead(db, actor.id), (head) => ({
        cursor: encodeInboxCursor({ seq: Math.max(cursor.seq, head), snoozeAt: now, snoozeItem: "" }),
        timedOut: true,
      })),
    );
  });
