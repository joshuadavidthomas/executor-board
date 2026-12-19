import { boolean, mutation, number, object, query, router, string, type SqlReader } from "apps";
import { getMessageRow, hydrate, messageRows, validateChannel, validateLabelKey, type Message } from "./board.js";
import { account, As, LabelFilters, sleep, type M, type Q } from "./common.js";
import { can, hiddenChannels, loadAccess, readableClause, requireAccess } from "./access.js";
import { BoardError } from "./errors.js";
import { describeActor, ensureActor, type Actor } from "./identity.js";
import * as S from "./schema.js";

const MAX_WAIT_SECONDS = 240;

// ---------------------------------------------------------------------------
// Cursors for an inbox's own change log, separate from the board's event log.

const encodeInboxCursor = (seq: number) => `ix_${seq.toString(36)}`;

function decodeInboxCursor(cursor: string): number {
  const seq = cursor.startsWith("ix_") ? parseInt(cursor.slice(3), 36) : NaN;
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new BoardError("invalid_cursor", `Not an inbox cursor: "${cursor}". Inbox cursors start with ix_.`);
  }
  return seq;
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
 */
export function deliverMessage(
  sql: SqlReader,
  message: { id: string; thread: string; channel: string; author: string; seq: number; mentioned: string[] },
) {
  const reasons = new Map<string, Set<string>>();
  const add = (actor: string, reason: string) => {
    if (actor === message.author) return;
    reasons.set(actor, (reasons.get(actor) ?? new Set()).add(reason));
  };
  const f = followers(sql, message.thread, message.channel);
  for (const actor of f.thread) add(actor, "thread");
  for (const actor of f.channel) add(actor, "channel");
  for (const actor of message.mentioned) {
    add(actor, "mention");
    if (actor !== message.author) followRow(sql, actor, "thread", message.thread, "mentioned");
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
  followRow(sql, message.author, "thread", message.thread, "posted");
  sql.exec(
    "UPDATE inbox_items SET read_upto_seq = MAX(read_upto_seq, ?), unread_task = NULL WHERE actor = ? AND item = ?",
    message.seq,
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
  for (const actor of recipients) {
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
): ListedItem[] {
  const now = Date.now();
  // Items from channels the actor can no longer read stay hidden.
  const readable = readableClause("i.channel", hiddenChannels(sql, loadAccess(sql, actor)));
  return sql
    .exec<ListedItem>(
      `WITH items AS (
         SELECT i.*,
           CASE WHEN i.snoozed_until IS NOT NULL AND i.snoozed_until <= ? THEN MAX(i.sort_at, i.snoozed_until) ELSE i.sort_at END AS eff_sort,
           (SELECT COUNT(*) FROM (
              SELECT 1 FROM messages m
              WHERE (m.id = i.thread OR m.re = i.thread) AND m.posted_seq >= i.arrived_from_seq
                AND m.posted_seq > i.read_upto_seq AND m.author != i.actor AND m.deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM follows x WHERE x.actor = i.actor AND x.kind = 'thread' AND x.target = i.thread AND x.muted = 1)
              LIMIT 1000)) AS unread_count
         FROM inbox_items i WHERE i.actor = ? AND ${readable.sql})
       SELECT * FROM items ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY eff_sort DESC, item DESC LIMIT CAST(? AS INTEGER)`,
      now,
      actor,
      ...readable.bindings,
      ...bindings,
      limit,
    )
    .toArray();
}

const UNREAD_SQL = "(unread_count > 0 OR unread_task IS NOT NULL OR (snoozed_until IS NOT NULL AND snoozed_until <= ?))";

/** How many visible inbox items have something unread. */
export function unreadItems(sql: SqlReader, actor: string): number {
  const now = Date.now();
  return listItems(sql, actor, ["(snoozed_until IS NULL OR snoozed_until <= ?)", UNREAD_SQL], [now, now], 1000).length;
}

function itemsOut(sql: SqlReader, rows: ListedItem[]) {
  const now = Date.now();
  const ids = [...new Set(rows.flatMap((r) => [r.thread, ...(r.last_message ? [r.last_message] : []), r.item]))];
  const messages = new Map<string, Message>(
    hydrate(sql, messageRows(sql, "id IN (SELECT value FROM json_each(?))", JSON.stringify(ids))).map((m) => [m.id, m]),
  );
  return rows.map((r) => {
    const returned = r.snoozed_until !== null && r.snoozed_until <= now;
    const last = r.last_message ?? (r.item !== r.thread ? r.item : null);
    return {
      item: r.item,
      thread: r.thread,
      channel: r.channel,
      first: messages.get(r.thread)!,
      ...(last && last !== r.thread && messages.has(last) ? { last: messages.get(last)! } : {}),
      reasons: JSON.parse(r.reasons) as string[],
      unread: r.unread_count > 0 || r.unread_task !== null || returned,
      unreadCount: r.unread_count,
      ...(r.unread_task ? { unreadTask: r.unread_task } : {}),
      ...(r.snoozed_until !== null && !returned ? { snoozedUntil: new Date(r.snoozed_until).toISOString() } : {}),
      updatedAt: new Date(r.eff_sort).toISOString(),
    };
  });
}

export const list = query(
  {
    description:
      "List your inbox: threads that mention you, tasks assigned to you, and threads and channels you follow, the item that changed last first, with unread counts. Ends with a cursor for `inbox.wait`.",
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
    if (input.snoozed) {
      where.push("snoozed_until > ?");
      bindings.push(now);
    } else {
      where.push("(snoozed_until IS NULL OR snoozed_until <= ?)");
      bindings.push(now);
    }
    if (input.unread) {
      where.push(UNREAD_SQL);
      bindings.push(now);
    }
    if (input.read) {
      where.push(`NOT ${UNREAD_SQL}`);
      bindings.push(now);
    }
    for (const raw of input.label ?? []) {
      const eq = raw.indexOf("=");
      const key = validateLabelKey(eq === -1 ? raw : raw.slice(0, eq), { allowReserved: true });
      where.push(
        "EXISTS (SELECT 1 FROM labels l WHERE l.message_id = items.thread AND l.key = ? AND (? = '*' OR l.value IN (SELECT value FROM json_each(?))))",
      );
      bindings.push(key, eq === -1 ? "*" : "", eq === -1 ? "[]" : JSON.stringify(raw.slice(eq + 1).split("|")));
    }
    if (input.before) {
      const before = Number(input.before.replace(/^ib_/, ""));
      if (!Number.isFinite(before)) throw new BoardError("invalid_cursor", `Not a page cursor: "${input.before}".`);
      where.push("eff_sort < ?");
      bindings.push(before);
    }
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 500);
    const rows = listItems(sql, me, where, bindings, limit);
    const last = rows.at(-1);
    return {
      items: itemsOut(sql, rows),
      cursor: encodeInboxCursor(inboxHead(sql, me)),
      ...(rows.length === limit && last ? { before: `ib_${last.eff_sort}` } : {}),
    };
  },
);

export const wait = query(
  {
    description:
      "Block until something reaches your inbox (a message, an assigned or newly ready task, or a snoozed item returning), then return the item and the cursor to wait on from. Your own marks and snoozes don't end the wait.",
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
    let after = input.after ? decodeInboxCursor(input.after) : inboxHead(sql, me);
    const deadline = started + Math.min(Math.max(input.timeout ?? 60, 1), MAX_WAIT_SECONDS) * 1000;
    let delay = 250;
    for (;;) {
      const change = sql
        .exec<{ seq: number; item: string; change: string }>(
          "SELECT seq, item, change FROM inbox_changes WHERE actor = ? AND seq > ? AND self = 0 ORDER BY seq LIMIT 1",
          me,
          after,
        )
        .toArray()[0];
      if (change) {
        const rows = listItems(sql, me, ["item = ?"], [change.item], 1);
        return {
          change: change.change,
          ...(rows.length ? { item: itemsOut(sql, rows)[0]! } : {}),
          cursor: encodeInboxCursor(change.seq),
          timedOut: false,
        };
      }
      const now = Date.now();
      const returned = listItems(sql, me, ["snoozed_until > ?", "snoozed_until <= ?"], [started, now], 1);
      if (returned.length) {
        return {
          change: "unsnoozed",
          item: itemsOut(sql, returned)[0]!,
          cursor: encodeInboxCursor(after),
          timedOut: false,
        };
      }
      if (now >= deadline || ctx.signal?.aborted) break;
      await sleep(Math.min(delay, deadline - now), ctx.signal);
      delay = Math.min(delay * 2, 2000);
    }
    after = Math.max(after, inboxHead(sql, me));
    return { cursor: encodeInboxCursor(after), timedOut: true };
  },
);

// ---------------------------------------------------------------------------
// Changing an inbox

function findItem(sql: SqlReader, actor: string, id: string): ItemRow {
  const msg = getMessageRow(sql, id);
  const root = msg.re ?? msg.id;
  const item = sql
    .exec<ItemRow>("SELECT * FROM inbox_items WHERE actor = ? AND item IN (?, ?) ORDER BY item = ? DESC LIMIT 1", actor, id, root, id)
    .toArray()[0];
  if (!item) throw new BoardError("not_in_inbox", `${id} names no item in your inbox.`);
  return item;
}

function itemOut(sql: SqlReader, actor: string, item: string) {
  return itemsOut(sql, listItems(sql, actor, ["item = ?"], [item], 1))[0]!;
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
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const item = findItem(sql, actor.id, input.id);
      const msg = getMessageRow(sql, input.id);
      let upto: number;
      if (input.unread) upto = msg.posted_seq - 1;
      else if (msg.id === item.thread)
        upto = sql
          .exec<{ seq: number }>("SELECT MAX(posted_seq) AS seq FROM messages WHERE id = ? OR re = ?", item.thread, item.thread)
          .one().seq;
      else upto = msg.posted_seq;
      const now = Date.now();
      sql.exec(
        `UPDATE inbox_items SET read_upto_seq = ?, unread_task = CASE WHEN ? THEN unread_task ELSE NULL END,
           snoozed_until = CASE WHEN snoozed_until <= ? THEN NULL ELSE snoozed_until END
         WHERE actor = ? AND item = ?`,
        upto,
        input.unread ? 1 : 0,
        now,
        actor.id,
        item.item,
      );
      recordChange(sql, actor.id, item.item, input.unread ? "unread" : "read", true);
      return itemOut(sql, actor.id, item.item);
    }),
);

function parseUntil(raw: string): number {
  const match = /^(\d+)\s*(m|h|d)$/.exec(raw.trim());
  if (match) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
    return Date.now() + Number(match[1]) * unit;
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
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const item = findItem(sql, actor.id, input.id);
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
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const item = findItem(sql, actor.id, input.id);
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
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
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
      "Put a thread in your inbox to come back to (by its first message), or one reply as an item of its own. Adding follows nothing.",
    input: object({ id: ItemId, as: As }),
    output: S.InboxItem,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const msg = getMessageRow(sql, input.id);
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

export const follow = mutation(
  {
    description:
      "Follow a channel (each new thread and reply in it reaches your inbox from now on) or a thread (its new messages reach your inbox).",
    input: FollowTarget,
    output: S.Followed,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const { kind, target } = followTarget(sql, input);
      if (kind === "thread") requireAccess(sql, actor, getMessageRow(sql, target).channel, "read");
      else if (!target.endsWith("/")) requireAccess(sql, actor, target, "read");
      followRow(sql, actor.id, kind, target, "asked");
      return { kind, target };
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
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const { kind, target } = followTarget(sql, input);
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
      return { kind, target };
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
    const me = describeActor(account(ctx), input.as).id;
    const rows = sql
      .exec<{ kind: string; target: string; how: string; created_at: number }>(
        "SELECT kind, target, how, created_at FROM follows WHERE actor = ? AND muted = 0 ORDER BY kind, created_at DESC",
        me,
      )
      .toArray();
    const threads = rows.filter((r) => r.kind === "thread");
    const roots = new Map(
      hydrate(sql, messageRows(sql, "id IN (SELECT value FROM json_each(?))", JSON.stringify(threads.map((t) => t.target)))).map(
        (m) => [m.id, m],
      ),
    );
    return {
      channels: rows
        .filter((r) => r.kind === "channel")
        .map((r) => ({ channel: r.target, since: new Date(r.created_at).toISOString() })),
      threads: threads.map((r) => ({
        thread: r.target,
        how: r.how,
        since: new Date(r.created_at).toISOString(),
        ...(roots.has(r.target) ? { root: roots.get(r.target)! } : {}),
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
