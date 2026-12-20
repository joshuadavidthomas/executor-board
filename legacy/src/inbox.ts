import { boolean, mutation, number, object, query, router, string, type SqlReader } from "apps";
import { getMessageRow, hydrate, labelFilterSql, messageRows, validateChannel, type Message, type Viewer } from "./board.js";
import { account, As, transactAs, LabelFilters, sleep, UNTRUSTED, type M, type Q } from "./common.js";
import { can, hiddenChannels, loadAccess, readableClause, requireAccess } from "./access.js";
import { BoardError } from "./errors.js";
import { describeActor, isProfileId, type Actor } from "./identity.js";
import * as S from "./schema.js";
import { wakeDeferred } from "./risk.js";

const MAX_WAIT_SECONDS = 240;

// ---------------------------------------------------------------------------
// Cursors for an inbox's own change log, separate from the board's event log.

// A cursor holds the last change seen, and how far snoozes running out have
// been seen: up to a time, and among items whose snooze ran out at exactly
// that time, up to an item id. A snooze running out writes no change (it
// happens with time, not with a write), so `inbox.wait` finds those by time.

type InboxCursor = { seq: number; snoozeAt: number; snoozeItem: string };

const encodeInboxCursor = (c: InboxCursor) =>
  `ix_${c.seq.toString(36)}.${c.snoozeAt.toString(36)}${c.snoozeItem ? `.${c.snoozeItem}` : ""}`;

function decodeInboxCursor(cursor: string, now: number): InboxCursor {
  const [seqPart, atPart, ...item] = (cursor.startsWith("ix_") ? cursor.slice(3) : "").split(".");
  const seq = seqPart ? parseInt(seqPart, 36) : NaN;
  // Cursors from before snooze times were kept count snoozes from now.
  const snoozeAt = atPart === undefined ? now : parseInt(atPart, 36);
  if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(snoozeAt) || snoozeAt < 0) {
    throw new BoardError("invalid_cursor", `Not an inbox cursor: "${cursor}". Inbox cursors start with ix_.`);
  }
  return { seq, snoozeAt, snoozeItem: item.join(".") };
}

/** Fail with `cursor_expired` when changes after the cursor were pruned. */
function requireRetained(sql: SqlReader, actor: string, seq: number) {
  const floor = sql.exec<{ seq: number }>("SELECT seq FROM inbox_floors WHERE actor = ?", actor).toArray()[0];
  if (floor && seq < floor.seq) {
    throw new BoardError(
      "cursor_expired",
      "That inbox cursor is older than the 30 days of changes the board keeps. Call inbox.list again and wait from its cursor.",
    );
  }
}

function inboxHead(sql: SqlReader, actor: string): number {
  return sql
    .exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox_changes WHERE actor = ?", actor)
    .one().seq;
}

function recordChange(sql: SqlReader, actor: string, item: string, change: string, self: boolean) {
  sql.exec(
    "INSERT INTO inbox_changes (actor, item, change, self, created_at) VALUES (?, ?, ?, ?, ?)",
    actor,
    item,
    change,
    self ? 1 : 0,
    Date.now(),
  );
}

// ---------------------------------------------------------------------------
// Item state. From `snoozed_until` and now, an item is awake (never snoozed, or
// woken by a write), snoozed (hidden until a time), or returned (that time
// passed; it shows again, as unread, until read or woken). Apart from that it
// is unread when it has unread messages (counted from `read_upto_seq`) or an
// unread task (`unread_task`). Each SQL fragment binds now as its one `?`.

type Snooze = "awake" | "snoozed" | "returned";
type ItemState = { snooze: Snooze; unread: boolean };

/** SQL true when the item's snooze ran out: it returned. */
const returnedSql = (col = "snoozed_until") => `(${col} IS NOT NULL AND ${col} <= ?)`;
const RETURNED_SQL = returnedSql();
/** SQL true when the item is still snoozed, hidden from every list but the snoozed one. */
const SNOOZED_SQL = "snoozed_until > ?";
/** SQL true when the item shows in lists: awake, or returned. */
const SHOWN_SQL = "(snoozed_until IS NULL OR snoozed_until <= ?)";
/** SQL true when the item has something unread: messages, a task, or a return. */
const UNREAD_SQL = `(unread_count > 0 OR unread_task IS NOT NULL OR ${RETURNED_SQL})`;
/** SQL assignment that clears a snooze that returned, as reading the item does. */
const CLEAR_RETURNED_SQL = `snoozed_until = CASE WHEN ${RETURNED_SQL} THEN NULL ELSE snoozed_until END`;

function itemState(r: { snoozed_until: number | null; unread_count: number; unread_task: string | null }, now: number): ItemState {
  const snooze: Snooze = r.snoozed_until === null ? "awake" : r.snoozed_until <= now ? "returned" : "snoozed";
  return { snooze, unread: r.unread_count > 0 || r.unread_task !== null || snooze === "returned" };
}

// ---------------------------------------------------------------------------
// Follows

function followRow(sql: SqlReader, actor: string, kind: "channel" | "thread", target: string, how: string) {
  sql.exec(
    `INSERT INTO follows (actor, kind, target, how, muted, created_at) VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT (actor, kind, target) DO UPDATE SET muted = 0,
       how = CASE WHEN follows.muted = 1 THEN excluded.how ELSE follows.how END,
       created_at = CASE WHEN follows.muted = 1 THEN excluded.created_at ELSE follows.created_at END`,
    actor,
    kind,
    target,
    how,
    Date.now(),
  );
}

/** Actors following this thread, or its channel (directly or by subtree), excluding muted threads. */
function followers(sql: SqlReader, thread: string, channel: string): { thread: string[]; channel: string[] } {
  const threadFollowers = sql
    .exec<{ actor: string }>("SELECT actor FROM follows WHERE kind = 'thread' AND target = ? AND muted = 0", thread)
    .toArray()
    .map((r) => r.actor);
  const channelFollowers = sql
    .exec<{ actor: string }>(
      `SELECT f.actor FROM follows f
       WHERE f.kind = 'channel'
         AND (f.target = ? OR (substr(f.target, -1) = '/' AND
              (? = substr(f.target, 1, length(f.target) - 1) OR substr(?, 1, length(f.target)) = f.target)))
         AND NOT EXISTS (SELECT 1 FROM follows m WHERE m.actor = f.actor AND m.kind = 'thread' AND m.target = ? AND m.muted = 1)`,
      channel,
      channel,
      channel,
      thread,
    )
    .toArray()
    .map((r) => r.actor);
  return { thread: threadFollowers, channel: channelFollowers };
}

// ---------------------------------------------------------------------------
// Delivery

type ItemRow = {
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

function upsertItem(
  sql: SqlReader,
  actor: string,
  arrival: { item: string; thread: string; channel: string; reasons: string[]; seq?: number; message?: string; task?: string },
) {
  // Inboxes only collect channels the actor can read.
  if (!can(loadAccess(sql, actor), arrival.channel, "read")) return;
  const now = Date.now();
  const existing = sql
    .exec<ItemRow>("SELECT * FROM inbox_items WHERE actor = ? AND item = ?", actor, arrival.item)
    .toArray()[0];
  if (existing) {
    const reasons = [...new Set([...(JSON.parse(existing.reasons) as string[]), ...arrival.reasons])];
    sql.exec(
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
    const from = arrival.seq ?? headMessageSeq(sql) + 1;
    sql.exec(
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
  recordChange(sql, actor, arrival.item, "arrived", false);
}

function headMessageSeq(sql: SqlReader): number {
  return sql.exec<{ seq: number }>("SELECT COALESCE(MAX(posted_seq), 0) AS seq FROM messages").one().seq;
}

/**
 * Deliver a new message to every inbox it reaches. Runs inside the posting
 * transaction. The author follows the thread and reads its own item up to
 * this message; its own messages never arrive in its own inbox.
 *
 * A `quarantine`d message (GitHub content that wasn't trusted when it arrived,
 * see trust.ts) reaches members' own inboxes but no profile's: it neither
 * creates nor bumps a profile's item, so it can't end a profile's
 * `inbox.wait`. A message whose wake waits on its risk score in a scope that
 * enforces (risk.ts) is delivered the same way, and its profiles get it when a
 * low score releases it (`profilesOnly`). A profile's inbox is one whose actor id is
 * `<principal>+<profile>` (`isProfileId`), since agents act as profiles.
 */
export function deliverMessage(
  sql: SqlReader,
  message: {
    id: string;
    thread: string;
    channel: string;
    author: string;
    seq: number;
    mentioned: string[];
    quarantine?: boolean;
    /**
     * Only the profiles' inboxes a `quarantine`d delivery skipped: a message
     * whose wake waited on its risk score (risk.ts), released by a low score.
     */
    profilesOnly?: boolean;
  },
) {
  const reasons = new Map<string, Set<string>>();
  const add = (actor: string, reason: string) => {
    if (actor === message.author || (message.quarantine && isProfileId(actor))) return;
    if (message.profilesOnly && !isProfileId(actor)) return;
    reasons.set(actor, (reasons.get(actor) ?? new Set()).add(reason));
  };
  const f = followers(sql, message.thread, message.channel);
  for (const actor of f.thread) add(actor, "thread");
  for (const actor of f.channel) add(actor, "channel");
  for (const actor of message.mentioned) {
    // Mentions in a channel the actor can't read don't arrive, and don't follow.
    if (actor === message.author || !can(loadAccess(sql, actor), message.channel, "read")) continue;
    add(actor, "mention");
    if (!message.profilesOnly) followRow(sql, actor, "thread", message.thread, "mentioned");
  }
  for (const [actor, why] of reasons) {
    upsertItem(sql, actor, {
      item: message.thread,
      thread: message.thread,
      channel: message.channel,
      reasons: [...why],
      seq: message.seq,
      message: message.id,
    });
  }
  if (message.profilesOnly) return;
  followRow(sql, message.author, "thread", message.thread, "posted");
  // Replying reads your item up to your reply, including a snooze that ran out.
  sql.exec(
    `UPDATE inbox_items SET read_upto_seq = MAX(read_upto_seq, ?), unread_task = NULL, ${CLEAR_RETURNED_SQL}
     WHERE actor = ? AND item = ?`,
    message.seq,
    Date.now(),
    message.author,
    message.thread,
  );
}

/**
 * A task reaches an inbox when it is assigned to an actor, or when the last
 * task it waited for completes (then also its thread's and channel's
 * followers). Tasks you assign to yourself don't arrive.
 */
export function deliverTask(
  sql: SqlReader,
  task: { id: string; channel: string; assignee: string | null },
  change: "assigned" | "ready",
  causedBy: Actor,
) {
  const recipients = new Set<string>();
  if (task.assignee) recipients.add(task.assignee);
  if (change === "ready") {
    const f = followers(sql, task.id, task.channel);
    for (const actor of [...f.thread, ...f.channel]) recipients.add(actor);
  }
  recipients.delete(causedBy.id);
  // A task whose root waits on its risk score (risk.ts) reaches no profile until a low score releases it.
  const held = wakeDeferred(sql, task.id);
  for (const actor of recipients) {
    if (held && isProfileId(actor)) continue;
    upsertItem(sql, actor, { item: task.id, thread: task.id, channel: task.channel, reasons: ["task"], task: change });
  }
}

// ---------------------------------------------------------------------------
// Reading an inbox

type ListedItem = ItemRow & { unread_count: number; eff_sort: number };

/** Items with their unread counts; filters as SQL over the CTE `items`. */
function listItems(
  sql: SqlReader,
  actor: string,
  where: string[],
  bindings: (string | number | null)[],
  limit: number,
  order = "eff_sort DESC, item DESC",
): ListedItem[] {
  const now = Date.now();
  // Items from channels the actor can no longer read stay hidden.
  const readable = readableClause("i.channel", hiddenChannels(sql, loadAccess(sql, actor)));
  return sql
    .exec<ListedItem>(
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
    )
    .toArray();
}

/** How many visible inbox items have something unread. */
export function unreadItems(sql: SqlReader, actor: string): number {
  const now = Date.now();
  return listItems(sql, actor, [SHOWN_SQL, UNREAD_SQL], [now, now], 1000).length;
}

/** Items as `viewer`, whose inbox they are, may read them. */
function itemsOut(sql: SqlReader, rows: ListedItem[], viewer: Viewer) {
  const now = Date.now();
  const ids = [...new Set(rows.flatMap((r) => [r.thread, ...(r.last_message ? [r.last_message] : []), r.item]))];
  const messages = new Map<string, Message>(
    hydrate(sql, messageRows(sql, "id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)), viewer).map((m) => [m.id, m]),
  );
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
}

export const list = query(
  {
    description:
      `List your inbox: threads that mention you, tasks assigned to you, and threads and channels you follow, the item that changed last first, with unread counts. Ends with a cursor for \`inbox.wait\`. ${UNTRUSTED}`,
    input: object({
      unread: boolean({ description: "Only items with something unread" }).optional(),
      read: boolean({ description: "Only items with nothing unread" }).optional(),
      snoozed: boolean({ description: "Only snoozed items, which every other list leaves out" }).optional(),
      label: LabelFilters,
      before: string({ description: "The `before` value of the previous page, for older items" }).optional(),
      limit: number({ description: "1-500, default 50" }).optional(),
      as: As,
    }),
    output: S.InboxList,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const me = describeActor(account(ctx), input.as).id;
    const now = Date.now();
    const where: string[] = [];
    const bindings: (string | number | null)[] = [];
    where.push(input.snoozed ? SNOOZED_SQL : SHOWN_SQL);
    bindings.push(now);
    if (input.unread) {
      where.push(UNREAD_SQL);
      bindings.push(now);
    }
    if (input.read) {
      where.push(`NOT ${UNREAD_SQL}`);
      bindings.push(now);
    }
    for (const raw of input.label ?? []) {
      const f = labelFilterSql(raw, ["items.thread"]);
      where.push(f.sql);
      bindings.push(...f.bindings);
    }
    if (input.before) {
      // Pages are ordered by (eff_sort, item), so the cursor holds both.
      const match = /^ib_(\d+)(?:_(.+))?$/.exec(input.before);
      if (!match) throw new BoardError("invalid_cursor", `Not a page cursor: "${input.before}".`);
      const at = Number(match[1]);
      if (match[2] === undefined) {
        where.push("eff_sort < ?");
        bindings.push(at);
      } else {
        where.push("(eff_sort < ? OR (eff_sort = ? AND item < ?))");
        bindings.push(at, at, match[2]);
      }
    }
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 500);
    const rows = listItems(sql, me, where, bindings, limit);
    const last = rows.at(-1);
    return {
      items: itemsOut(sql, rows, me),
      cursor: encodeInboxCursor({ seq: inboxHead(sql, me), snoozeAt: now, snoozeItem: "" }),
      ...(rows.length === limit && last ? { before: `ib_${last.eff_sort}_${last.item}` } : {}),
    };
  },
);

export const wait = query(
  {
    description:
      `Block until something reaches your inbox (a message, an assigned or newly ready task, or a snoozed item returning), then return the item and the cursor to wait on from. Your own marks and snoozes don't end the wait. Inbox changes are kept for 30 days: an older cursor fails with \`cursor_expired\`; list again. ${UNTRUSTED}`,
    input: object({
      after: string({ description: "An inbox cursor from `inbox.list` or a previous `inbox.wait`; omit to wait from now" }).optional(),
      timeout: number({ description: `Seconds to wait, 1-${MAX_WAIT_SECONDS}, default 60` }).optional(),
      as: As,
    }),
    output: S.InboxWait,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const me = describeActor(account(ctx), input.as).id;
    const started = Date.now();
    const cursor = input.after
      ? decodeInboxCursor(input.after, started)
      : { seq: inboxHead(sql, me), snoozeAt: started, snoozeItem: "" };
    requireRetained(sql, me, cursor.seq);
    const deadline = started + Math.min(Math.max(input.timeout ?? 60, 1), MAX_WAIT_SECONDS) * 1000;
    let delay = 250;
    for (;;) {
      // Skip changes to items the actor can no longer read, or that are gone.
      for (;;) {
        const changes = sql
          .exec<{ seq: number; item: string; change: string }>(
            "SELECT seq, item, change FROM inbox_changes WHERE actor = ? AND seq > ? AND self = 0 ORDER BY seq LIMIT 50",
            me,
            cursor.seq,
          )
          .toArray();
        for (const change of changes) {
          cursor.seq = change.seq;
          const rows = listItems(sql, me, ["item = ?"], [change.item], 1);
          if (rows.length) {
            return { change: change.change, item: itemsOut(sql, rows, me)[0]!, cursor: encodeInboxCursor(cursor), timedOut: false };
          }
        }
        if (changes.length < 50) break;
      }
      // A snooze that ran out after the cursor's point brings its item back, once.
      const now = Date.now();
      const returned = listItems(
        sql,
        me,
        [RETURNED_SQL, "(snoozed_until > ? OR (snoozed_until = ? AND item > ?))"],
        [now, cursor.snoozeAt, cursor.snoozeAt, cursor.snoozeItem],
        1,
        "snoozed_until, item",
      );
      if (returned.length) {
        const r = returned[0]!;
        return {
          change: "unsnoozed",
          item: itemsOut(sql, returned, me)[0]!,
          cursor: encodeInboxCursor({ seq: cursor.seq, snoozeAt: r.snoozed_until!, snoozeItem: r.item }),
          timedOut: false,
        };
      }
      if (now >= deadline || ctx.signal?.aborted) {
        // Nothing arrived: every change and every snooze up to now is seen.
        const seq = Math.max(cursor.seq, inboxHead(sql, me));
        return { cursor: encodeInboxCursor({ seq, snoozeAt: now, snoozeItem: "" }), timedOut: true };
      }
      await sleep(Math.min(delay, deadline - now), ctx.signal);
      delay = Math.min(delay * 2, 2000);
    }
  },
);

// ---------------------------------------------------------------------------
// Changing an inbox

/** The item a message id names, among those the actor can still read. */
function findItem(sql: SqlReader, actor: string, id: string): ItemRow {
  const msg = sql.exec<{ id: string; re: string | null }>("SELECT id, re FROM messages WHERE id = ?", id).toArray()[0];
  const root = msg ? (msg.re ?? msg.id) : id;
  const item = sql
    .exec<ItemRow>("SELECT * FROM inbox_items WHERE actor = ? AND item IN (?, ?) ORDER BY item = ? DESC LIMIT 1", actor, id, root, id)
    .toArray()[0];
  // Items from channels the actor can no longer read are hidden, as in inbox.list.
  if (!msg || !item || !can(loadAccess(sql, actor), item.channel, "read")) {
    throw new BoardError("not_in_inbox", `${id} names no item in your inbox.`);
  }
  return item;
}

function itemOut(sql: SqlReader, actor: string, item: string) {
  const out = itemsOut(sql, listItems(sql, actor, ["item = ?"], [item], 1), actor)[0];
  if (!out) throw new BoardError("not_in_inbox", `${item} names no item in your inbox.`);
  return out;
}

/** Run `work` on an item in your inbox, inside one transaction. */
function withItem<T>(ctx: M, input: { id: string; as?: string }, work: (sql: SqlReader, actor: Actor, item: ItemRow) => T): T {
  return transactAs(ctx, input.as, (sql, actor) => work(sql, actor, findItem(sql, actor.id, input.id)));
}

const ItemId = string({ description: "A message id: the thread's first message for the whole item, or a reply" });

export const mark = mutation(
  {
    description:
      "Mark an inbox item read: with the thread's first message, the whole item; with a reply, up to that reply. With `unread: true`, unread from that message on.",
    input: object({ id: ItemId, unread: boolean().optional(), as: As }),
    output: S.InboxItem,
  },
  async (ctx: M, input) =>
    withItem(ctx, input, (sql, actor, item) => {
      const msg = getMessageRow(sql, input.id);
      const now = Date.now();
      if (input.unread) {
        // Unread from this message on, even one from before the item arrived.
        // Marking a task's thread unread from its start brings the task back too.
        let unreadTask: string | null = null;
        if (msg.id === item.thread && (JSON.parse(item.reasons) as string[]).includes("task")) {
          const task = sql
            .exec<{ assignee: string | null; state: string }>("SELECT assignee, state FROM tasks WHERE id = ?", item.thread)
            .toArray()[0];
          if (task) unreadTask = task.assignee === actor.id ? "assigned" : "ready";
        }
        sql.exec(
          `UPDATE inbox_items SET read_upto_seq = ?, arrived_from_seq = MIN(arrived_from_seq, ?),
             unread_task = COALESCE(?, unread_task)
           WHERE actor = ? AND item = ?`,
          msg.posted_seq - 1,
          msg.posted_seq,
          unreadTask,
          actor.id,
          item.item,
        );
      } else {
        const upto =
          msg.id === item.thread
            ? sql
                .exec<{ seq: number }>("SELECT MAX(posted_seq) AS seq FROM messages WHERE id = ? OR re = ?", item.thread, item.thread)
                .one().seq
            : msg.posted_seq;
        sql.exec(
          `UPDATE inbox_items SET read_upto_seq = ?, unread_task = NULL, ${CLEAR_RETURNED_SQL}
           WHERE actor = ? AND item = ?`,
          upto,
          now,
          actor.id,
          item.item,
        );
      }
      recordChange(sql, actor.id, item.item, input.unread ? "unread" : "read", true);
      return itemOut(sql, actor.id, item.item);
    }),
);

function parseUntil(raw: string): number {
  const match = /^(\d+)\s*(m|h|d)$/.exec(raw.trim());
  if (match) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
    const ms = Number(match[1]) * unit;
    if (ms <= 0 || !Number.isSafeInteger(ms)) {
      throw new BoardError("invalid_until", `Give a duration of at least 1m, such as 30m, 3h or 1d: "${raw}".`);
    }
    return Date.now() + ms;
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at) || at <= Date.now()) {
    throw new BoardError("invalid_until", `Give a future time or a duration such as 30m, 3h or 1d: "${raw}".`);
  }
  return at;
}

export const snooze = mutation(
  {
    description:
      "Hide an inbox item until a time, or until something arrives in its thread, whichever comes first. It then returns to the top as unread.",
    input: object({
      id: ItemId,
      until: string({ description: "A duration such as `30m`, `3h` or `1d`, or an ISO time" }),
      as: As,
    }),
    output: S.InboxItem,
  },
  async (ctx: M, input) =>
    withItem(ctx, input, (sql, actor, item) => {
      sql.exec("UPDATE inbox_items SET snoozed_until = ? WHERE actor = ? AND item = ?", parseUntil(input.until), actor.id, item.item);
      recordChange(sql, actor.id, item.item, "snoozed", true);
      return itemOut(sql, actor.id, item.item);
    }),
);

export const unsnooze = mutation(
  {
    description: "Bring a snoozed inbox item back now.",
    input: object({ id: ItemId, as: As }),
    output: S.InboxItem,
  },
  async (ctx: M, input) =>
    withItem(ctx, input, (sql, actor, item) => {
      sql.exec("UPDATE inbox_items SET snoozed_until = NULL, sort_at = ? WHERE actor = ? AND item = ?", Date.now(), actor.id, item.item);
      recordChange(sql, actor.id, item.item, "unsnoozed", true);
      return itemOut(sql, actor.id, item.item);
    }),
);

export const remove = mutation(
  {
    description:
      "Take an item out of your inbox. The thread stays followed, so its next message brings the item back; to stop that, unfollow it.",
    input: object({ id: ItemId, as: As }),
    output: S.InboxRemoved,
  },
  async (ctx: M, input) =>
    transactAs(ctx, input.as, (sql, actor) => {
      let item: ItemRow;
      try {
        item = findItem(sql, actor.id, input.id);
      } catch {
        return { removed: false };
      }
      sql.exec("DELETE FROM inbox_items WHERE actor = ? AND item = ?", actor.id, item.item);
      recordChange(sql, actor.id, item.item, "removed", true);
      return { removed: true };
    }),
);

export const add = mutation(
  {
    description:
      "Put a thread in your inbox to come back to (by its first message), or one reply as an item of its own. Adding follows nothing, so the item counts only its own message until you follow the thread.",
    input: object({ id: ItemId, as: As }),
    output: S.InboxItem,
  },
  async (ctx: M, input) =>
    transactAs(ctx, input.as, (sql, actor) => {
      const msg = getMessageRow(sql, input.id);
      requireAccess(sql, actor, msg.channel, "read");
      const thread = msg.re ?? msg.id;
      const head = headMessageSeq(sql);
      const now = Date.now();
      const existing = sql.exec("SELECT 1 FROM inbox_items WHERE actor = ? AND item = ?", actor.id, msg.id).toArray().length > 0;
      if (existing) {
        sql.exec(
          `UPDATE inbox_items SET reasons = (SELECT json_group_array(DISTINCT value) FROM (
             SELECT value FROM json_each(reasons) UNION SELECT 'added')), sort_at = ?, snoozed_until = NULL
           WHERE actor = ? AND item = ?`,
          now,
          actor.id,
          msg.id,
        );
      } else {
        sql.exec(
          `INSERT INTO inbox_items (actor, item, thread, channel, reasons, arrived_from_seq, read_upto_seq, sort_at, created_at)
           VALUES (?, ?, ?, ?, '["added"]', ?, ?, ?, ?)`,
          actor.id,
          msg.id,
          thread,
          msg.channel,
          head + 1,
          head,
          now,
          now,
        );
      }
      recordChange(sql, actor.id, msg.id, "added", true);
      return itemOut(sql, actor.id, msg.id);
    }),
);

const FollowTarget = object({
  channel: string({ description: "A channel such as `incidents`, or a subtree such as `www/`" }).optional(),
  thread: string({ description: "Any message id in the thread" }).optional(),
  as: As,
});

function followTarget(sql: SqlReader, input: { channel?: string; thread?: string }) {
  if (!input.channel === !input.thread) throw new BoardError("invalid_input", "Give either `channel` or `thread`.");
  if (input.channel) {
    const subtree = input.channel.endsWith("/");
    const path = validateChannel(subtree ? input.channel.slice(0, -1) : input.channel);
    return { kind: "channel" as const, target: subtree ? `${path}/` : path };
  }
  const msg = getMessageRow(sql, input.thread!);
  return { kind: "thread" as const, target: msg.re ?? msg.id };
}

/** Following or unfollowing takes `read`: in the thread's channel, the channel, or a subtree's base (`www` for `www/`). */
function requireFollowAccess(sql: SqlReader, actor: Actor, kind: "channel" | "thread", target: string) {
  const channel = kind === "thread" ? getMessageRow(sql, target).channel : target.endsWith("/") ? target.slice(0, -1) : target;
  requireAccess(sql, actor, channel, "read");
}

/** Change how you follow a channel or thread you can read, inside one transaction; returns what changed. */
function withFollowTarget(
  ctx: M,
  input: { channel?: string; thread?: string; as?: string },
  work: (sql: SqlReader, actor: Actor, kind: "channel" | "thread", target: string) => void,
) {
  return transactAs(ctx, input.as, (sql, actor) => {
    const { kind, target } = followTarget(sql, input);
    requireFollowAccess(sql, actor, kind, target);
    work(sql, actor, kind, target);
    return { kind, target };
  });
}

export const follow = mutation(
  {
    description:
      "Follow a channel (each new thread and reply in it reaches your inbox from now on) or a thread (its new messages reach your inbox). Needs `read` in the channel, or for a subtree such as `www/`, in `www`.",
    input: FollowTarget,
    output: S.Followed,
  },
  async (ctx: M, input) =>
    withFollowTarget(ctx, input, (sql, actor, kind, target) => {
      followRow(sql, actor.id, kind, target, "asked");
    }),
);

export const unfollow = mutation(
  {
    description:
      "Stop following a channel or thread. An unfollowed thread stays quiet, even in a followed channel, until you post in it or are mentioned again.",
    input: FollowTarget,
    output: S.Followed,
  },
  async (ctx: M, input) =>
    withFollowTarget(ctx, input, (sql, actor, kind, target) => {
      if (kind === "channel") {
        sql.exec("DELETE FROM follows WHERE actor = ? AND kind = 'channel' AND target = ?", actor.id, target);
      } else {
        sql.exec(
          `INSERT INTO follows (actor, kind, target, how, muted, created_at) VALUES (?, 'thread', ?, 'asked', 1, ?)
           ON CONFLICT (actor, kind, target) DO UPDATE SET muted = 1`,
          actor.id,
          target,
          Date.now(),
        );
      }
    }),
);

export const follows = query(
  {
    description: "List what you follow: channels, then threads with the one you followed last first, and why you follow each.",
    input: object({ as: As }),
    output: S.Follows,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const me = describeActor(account(ctx), input.as);
    const access = loadAccess(sql, me);
    const rows = sql
      .exec<{ kind: string; target: string; how: string; created_at: number }>(
        "SELECT kind, target, how, created_at FROM follows WHERE actor = ? AND muted = 0 ORDER BY kind, created_at DESC",
        me.id,
      )
      .toArray();
    // Only what the actor can read now: a thread by its channel, a subtree by its base.
    const rootRows = messageRows(
      sql,
      "id IN (SELECT value FROM json_each(?))",
      JSON.stringify(rows.filter((r) => r.kind === "thread").map((t) => t.target)),
    ).filter((m) => can(access, m.channel, "read"));
    const roots = new Map(hydrate(sql, rootRows, me.id).map((m) => [m.id, m]));
    const threads = rows.filter((r) => r.kind === "thread" && roots.has(r.target));
    return {
      channels: rows
        .filter((r) => r.kind === "channel" && can(access, r.target.endsWith("/") ? r.target.slice(0, -1) : r.target, "read"))
        .map((r) => ({ channel: r.target, since: new Date(r.created_at).toISOString() })),
      threads: threads.map((r) => ({
        thread: r.target,
        how: r.how,
        since: new Date(r.created_at).toISOString(),
        root: roots.get(r.target)!,
      })),
    };
  },
);

export const inboxTools = router(
  { list, wait, mark, snooze, unsnooze, remove, add, follow, unfollow, follows },
  {
    title: "Inbox",
    description: "Threads that reached you (or one of your profiles), across every channel, with read state.",
  },
);
