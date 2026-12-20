/** Reading an inbox: items with unread counts, as tools return them. Inside a transaction. */
import { Effect } from "effect";
import { can, hiddenChannels, loadAccess, readableClause } from "../access.ts";
import type { Db, Param } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";
import { hydrate, messageRows, type Viewer } from "../hydrate.ts";
import type { InboxItem } from "../shapes/inbox.ts";
import { itemState, returnedSql, SHOWN_SQL, UNREAD_SQL } from "./state.ts";

export type ItemRow = {
  actor: string;
  item: string;
  thread: string;
  channel: string;
  reasons: string;
  arrived_from_seq: number;
  read_upto_seq: number;
  unread_task: string | null;
  last_message: string | null;
  sort_at: number;
  snoozed_until: number | null;
  created_at: number;
};

export type ListedItem = ItemRow & { unread_count: number; eff_sort: number };

/** Items with their unread counts; filters as SQL over the CTE `items`. */
export const listItems = (
  db: Db,
  actor: string,
  where: string[],
  bindings: Param[],
  limit: number,
  now: number,
  order = "eff_sort DESC, item DESC",
) =>
  Effect.gen(function* () {
    // Items from channels the actor can no longer read stay hidden.
    const readable = readableClause("i.channel", yield* hiddenChannels(db, yield* loadAccess(db, actor)));
    return yield* db.all<ListedItem>(
      `WITH items AS (
         SELECT i.*,
           CASE WHEN ${returnedSql("i.snoozed_until")} THEN MAX(i.sort_at, i.snoozed_until) ELSE i.sort_at END AS eff_sort,
           (SELECT COUNT(*) FROM (
              SELECT 1 FROM messages m
              -- An added reply, or a thread only added (followed by nothing), counts its own message alone.
              WHERE (CASE WHEN i.item != i.thread OR NOT EXISTS (SELECT 1 FROM json_each(i.reasons) r WHERE r.value != 'added')
                          THEN m.id = i.item ELSE (m.id = i.thread OR m.re = i.thread) END)
                AND m.posted_seq >= i.arrived_from_seq
                AND m.posted_seq > i.read_upto_seq AND m.author != i.actor AND m.deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM follows x WHERE x.actor = i.actor AND x.kind = 'thread' AND x.target = i.thread AND x.muted = 1)
              LIMIT 1000)) AS unread_count
         FROM inbox_items i WHERE i.actor = ? AND ${readable.sql})
       SELECT * FROM items ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ${order} LIMIT CAST(? AS INTEGER)`,
      now,
      actor,
      ...readable.bindings,
      ...bindings,
      limit,
    );
  });

/** How many visible inbox items have something unread. */
export const unreadItems = (db: Db, actor: string, now: number) =>
  Effect.map(listItems(db, actor, [SHOWN_SQL, UNREAD_SQL], [now, now], 1000, now), (rows) => rows.length);

/** Items as `viewer`, whose inbox they are, may read them. */
export const itemsOut = (db: Db, rows: ListedItem[], viewer: Viewer, now: number): Effect.Effect<InboxItem[]> =>
  Effect.gen(function* () {
    const ids = [...new Set(rows.flatMap((r) => [r.thread, ...(r.last_message ? [r.last_message] : []), r.item]))];
    const hydrated = yield* hydrate(db, yield* messageRows(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)), viewer);
    const messages = new Map(hydrated.map((m) => [m.id, m]));
    return rows.map((r) => {
      const state = itemState(r, now);
      const last = r.last_message ?? (r.item !== r.thread ? r.item : null);
      const first = messages.get(r.thread)!;
      return {
        item: r.item,
        thread: r.thread,
        channel: r.channel,
        first,
        ...(last && last !== r.thread && messages.has(last) ? { last: messages.get(last)! } : {}),
        reasons: JSON.parse(r.reasons) as string[],
        unread: state.unread,
        unreadCount: r.unread_count,
        ...(r.unread_task ? { unreadTask: r.unread_task } : {}),
        ...(state.snooze === "snoozed" ? { snoozedUntil: new Date(r.snoozed_until!).toISOString() } : {}),
        updatedAt: new Date(r.eff_sort).toISOString(),
        provenance: first.provenance,
      };
    });
  });

/** The item a message id names, among those the actor can still read. */
export const findItem = (db: Db, actor: string, id: string): Effect.Effect<ItemRow, BoardError> =>
  Effect.gen(function* () {
    const msg = yield* db.first<{ id: string; re: string | null }>("SELECT id, re FROM messages WHERE id = ?", id);
    const root = msg ? (msg.re ?? msg.id) : id;
    const item = yield* db.first<ItemRow>(
      "SELECT * FROM inbox_items WHERE actor = ? AND item IN (?, ?) ORDER BY item = ? DESC LIMIT 1",
      actor,
      id,
      root,
      id,
    );
    // Items from channels the actor can no longer read are hidden, as in inbox.list.
    if (!msg || !item || !can(yield* loadAccess(db, actor), item.channel, "read")) {
      return yield* boardError("not_in_inbox", `${id} names no item in your inbox.`);
    }
    return item;
  });

export const itemOut = (db: Db, actor: string, item: string, now: number): Effect.Effect<InboxItem, BoardError> =>
  Effect.gen(function* () {
    const [out] = yield* itemsOut(db, yield* listItems(db, actor, ["item = ?"], [item], 1, now), actor, now);
    if (!out) return yield* boardError("not_in_inbox", `${item} names no item in your inbox.`);
    return out;
  });

export const inboxHead = (db: Db, actor: string) =>
  Effect.map(db.one<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox_changes WHERE actor = ?", actor), (r) => r.seq);

/** Fail with `cursor_expired` when changes after the cursor were pruned. */
export const requireRetained = (db: Db, actor: string, seq: number): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    const floor = yield* db.first<{ seq: number }>("SELECT seq FROM inbox_floors WHERE actor = ?", actor);
    if (floor && seq < floor.seq) {
      return yield* boardError(
        "cursor_expired",
        "That inbox cursor is older than the 30 days of changes the board keeps. Call inbox.list again and wait from its cursor.",
      );
    }
  });
