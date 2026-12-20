/**
 * The board's event log: one ordered row per change. Cursors are opaque to
 * callers (pass them back exactly as returned); inside they're the log's seq.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import type { Actor } from "./identity.ts";

export function encodeCursor(seq: number): string {
  return `cur_${seq.toString(36)}`;
}

/** A cursor, or a message id the caller can read (`canRead` decides by channel). */
export const decodeCursor = (
  db: Db,
  cursor: string,
  canRead: (channel: string) => boolean,
): Effect.Effect<number, BoardError> =>
  Effect.gen(function* () {
    if (cursor.startsWith("cur_")) {
      const seq = parseInt(cursor.slice(4), 36);
      if (Number.isSafeInteger(seq) && seq >= 0) return seq;
    } else if (cursor.startsWith("msg_")) {
      const row = yield* db.first<{ posted_seq: number; channel: string }>(
        "SELECT posted_seq, channel FROM messages WHERE id = ?",
        cursor,
      );
      if (row && canRead(row.channel)) return row.posted_seq;
      return yield* boardError("message_not_found", `No message ${cursor}.`);
    }
    return yield* boardError("invalid_cursor", `Not a cursor or message id: "${cursor}".`);
  });

export const headSeq = (db: Db): Effect.Effect<number> =>
  Effect.map(db.one<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM events"), (r) => r.seq);

export type EventInput = {
  type: string;
  actor: Actor;
  channel?: string | null;
  messageId?: string | null;
  threadId?: string | null;
  payload?: Record<string, unknown>;
  /** False for bookkeeping, such as a renewed lease, that isn't thread activity. */
  bump?: boolean;
};

/** Append one event and bump its thread's activity. Call inside a transaction. */
export const appendEvent = (db: Db, event: EventInput, now: number): Effect.Effect<number> =>
  Effect.gen(function* () {
    const { seq } = yield* db.one<{ seq: number }>(
      `INSERT INTO events (type, channel, message_id, thread_id, actor, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
      event.type,
      event.channel ?? null,
      event.messageId ?? null,
      event.threadId ?? null,
      event.actor.id,
      JSON.stringify(event.payload ?? {}),
      now,
    );
    if (event.threadId && event.bump !== false) {
      yield* db.run("UPDATE messages SET activity_seq = ? WHERE id = ?", seq, event.threadId);
    }
    return seq;
  });
