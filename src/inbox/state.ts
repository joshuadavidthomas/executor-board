/**
 * An inbox's cursors and item state, as plain functions and SQL fragments.
 *
 * A cursor holds the last change seen in the inbox's own change log (separate
 * from the board's event log), and how far snoozes running out have been
 * seen: up to a time, and among items whose snooze ran out at exactly that
 * time, up to an item id. A snooze running out writes no change (it happens
 * with time, not with a write), so `inbox.wait` finds those by time.
 *
 * From `snoozed_until` and now, an item is awake (never snoozed, or woken by a
 * write), snoozed (hidden until a time), or returned (that time passed; it
 * shows again, as unread, until read or woken). Apart from that it is unread
 * when it has unread messages (counted from `read_upto_seq`) or an unread task
 * (`unread_task`). Each SQL fragment binds now as its one `?`.
 */
import { boardError } from "../errors.ts";

export type InboxCursor = { seq: number; snoozeAt: number; snoozeItem: string };

export const encodeInboxCursor = (c: InboxCursor) =>
  `ix_${c.seq.toString(36)}.${c.snoozeAt.toString(36)}${c.snoozeItem ? `.${c.snoozeItem}` : ""}`;

/** Throws a BoardError for anything but an inbox cursor. */
export function decodeInboxCursor(cursor: string, now: number): InboxCursor {
  const [seqPart, atPart, ...item] = (cursor.startsWith("ix_") ? cursor.slice(3) : "").split(".");
  const seq = seqPart ? parseInt(seqPart, 36) : NaN;
  // Cursors without a snooze time count snoozes from now.
  const snoozeAt = atPart === undefined ? now : parseInt(atPart, 36);
  if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(snoozeAt) || snoozeAt < 0) {
    throw boardError("invalid_cursor", `Not an inbox cursor: "${cursor}". Inbox cursors start with ix_.`);
  }
  return { seq, snoozeAt, snoozeItem: item.join(".") };
}

type Snooze = "awake" | "snoozed" | "returned";

/** SQL true when the item's snooze ran out: it returned. */
export const returnedSql = (col = "snoozed_until") => `(${col} IS NOT NULL AND ${col} <= ?)`;
export const RETURNED_SQL = returnedSql();
/** SQL true when the item is still snoozed, hidden from every list but the snoozed one. */
export const SNOOZED_SQL = "snoozed_until > ?";
/** SQL true when the item shows in lists: awake, or returned. */
export const SHOWN_SQL = "(snoozed_until IS NULL OR snoozed_until <= ?)";
/** SQL true when the item has something unread: messages, a task, or a return. */
export const UNREAD_SQL = `(unread_count > 0 OR unread_task IS NOT NULL OR ${RETURNED_SQL})`;
/** SQL assignment that clears a snooze that returned, as reading the item does. */
export const CLEAR_RETURNED_SQL = `snoozed_until = CASE WHEN ${RETURNED_SQL} THEN NULL ELSE snoozed_until END`;

export function itemState(r: { snoozed_until: number | null; unread_count: number; unread_task: string | null }, now: number) {
  const snooze: Snooze = r.snoozed_until === null ? "awake" : r.snoozed_until <= now ? "returned" : "snoozed";
  return { snooze, unread: r.unread_count > 0 || r.unread_task !== null || snooze === "returned" };
}

/** A snooze's end: a duration such as `30m`, `3h` or `1d`, or a future ISO time. Throws a BoardError. */
export function parseUntil(raw: string, now: number): number {
  const match = /^(\d+)\s*(m|h|d)$/.exec(raw.trim());
  if (match) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
    const ms = Number(match[1]) * unit;
    if (ms <= 0 || !Number.isSafeInteger(ms)) {
      throw boardError("invalid_until", `Give a duration of at least 1m, such as 30m, 3h or 1d: "${raw}".`);
    }
    return now + ms;
  }
  const at = Date.parse(raw);
  if (Number.isNaN(at) || at <= now) {
    throw boardError("invalid_until", `Give a future time or a duration such as 30m, 3h or 1d: "${raw}".`);
  }
  return at;
}
