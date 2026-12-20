/**
 * Writing messages: posts and replies, with their labels, mentions and the
 * event that records them. Everything here runs inside the write's
 * transaction (acting.ts `transactAs`).
 *
 * Later phases hook in where legacy/src/messages.ts did: files attach after
 * the insert, sync records an inbound message's origin, the risk queue and
 * GitHub trust decide whether the message wakes agents, and inbox delivery
 * runs last.
 */
import { Effect } from "effect";
import { hiddenChannels, loadAccess, requireAccess, visibleActorClause } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, pure, type BoardError } from "./errors.ts";
import type { Actor } from "./identity.ts";
import { appendEvent, encodeCursor } from "./log.ts";
import { resolveMentions } from "./mentions.ts";
import { validateBlocks, validateLabelKey, validateLabelValue, validateText } from "./validate.ts";

export type PostInput = {
  channel: string;
  re: string | null;
  replyTo: string | null;
  text: string;
  labels?: Readonly<Record<string, string>> | undefined;
  blocks?: readonly unknown[] | undefined;
  idempotencyKey?: string | undefined;
  /** Keep off every synced platform; on a root, the whole thread. */
  noSync?: boolean | undefined;
  /** False for text from another platform, whose @names aren't board handles. */
  resolveMentions?: boolean | undefined;
};

/** What a post or reply takes beyond where it goes. */
export type WriteInput = Pick<PostInput, "text" | "labels" | "blocks" | "noSync" | "idempotencyKey">;
export type Place = Pick<PostInput, "channel" | "re" | "replyTo">;

export type Written = { id: string; warnings: string[]; created: boolean; cursor: string };

/**
 * The message an earlier write with this idempotency key created, if any.
 * A key names one write: reusing it for another channel or thread fails.
 */
export const findIdempotent = (
  db: Db,
  actor: Actor,
  key: string | undefined,
  where: { channel: string; re: string | null },
): Effect.Effect<string | undefined, BoardError> =>
  Effect.gen(function* () {
    if (!key) return undefined;
    const existing = yield* db.first<{ id: string; channel: string; re: string | null }>(
      "SELECT id, channel, re FROM messages WHERE author = ? AND idempotency_key = ?",
      actor.id,
      key,
    );
    if (!existing) return undefined;
    if (existing.channel !== where.channel || existing.re !== where.re) {
      return yield* boardError(
        "idempotency_key_reused",
        `The idempotency key "${key}" already posted in another ${where.re === null ? "channel or thread" : "thread"}; use a new key for a new write.`,
      );
    }
    yield* requireAccess(db, actor, existing.channel, "read");
    return existing.id;
  });

/** Posting takes `post` in the channel; setting labels takes `label` too. */
export const requirePost = (db: Db, actor: Actor, channel: string, labels?: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const access = yield* requireAccess(db, actor, channel, "post");
    if (Object.keys(labels ?? {}).length) yield* requireAccess(db, actor, channel, "label", access);
  });

/** Start a thread in a validated channel, creating the channel on its first post. */
export const startThread = (db: Db, actor: Actor, channel: string, input: WriteInput, now: number) =>
  Effect.gen(function* () {
    yield* requirePost(db, actor, channel, input.labels);
    yield* db.run("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", channel, actor.id, now);
    return yield* insertMessage(db, actor, { ...input, channel, re: null, replyTo: null }, now);
  });

/** The actors a writer can mention: those `actors` lists for them. */
export const mentionScope = (db: Db, actor: Actor) =>
  Effect.gen(function* () {
    const access = yield* loadAccess(db, actor);
    return visibleActorClause(access, yield* hiddenChannels(db, access));
  });

/** Checked labels, blocks and text, before anything is written. */
const validated = (input: PostInput) =>
  pure(() => ({
    labels: Object.entries(input.labels ?? {}).map(([key, value]) => [validateLabelKey(key), validateLabelValue(key, value)] as const),
    blocks: validateBlocks(input.blocks),
    text: validateText(input.text),
  }));

/** Insert a root or reply with its labels and mentions, and log `message.posted`. */
export const insertMessage = (db: Db, actor: Actor, input: PostInput, now: number): Effect.Effect<Written, BoardError> =>
  Effect.gen(function* () {
    const existing = yield* findIdempotent(db, actor, input.idempotencyKey, { channel: input.channel, re: input.re });
    if (existing) return { id: existing, warnings: [], created: false, cursor: "" };
    const { labels, blocks, text } = yield* validated(input);
    const mentions =
      input.resolveMentions === false
        ? { text, mentioned: [] as string[], warnings: [] as string[] }
        : yield* resolveMentions(db, text, yield* mentionScope(db, actor));
    const id = `msg_${crypto.randomUUID()}`;
    yield* db.run(
      `INSERT INTO messages (id, channel, re, reply_to, author, text, blocks, idempotency_key, no_sync, posted_seq, activity_seq, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
      id,
      input.channel,
      input.re,
      input.replyTo,
      actor.id,
      mentions.text,
      JSON.stringify(blocks),
      input.idempotencyKey ?? null,
      input.noSync ? 1 : 0,
      now,
    );
    for (const [key, value] of labels) yield* db.run("INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?)", id, key, value);
    for (const mentioned of mentions.mentioned) {
      yield* db.run("INSERT OR IGNORE INTO mentions (message_id, actor) VALUES (?, ?)", id, mentioned);
    }
    const seq = yield* appendEvent(
      db,
      {
        type: "message.posted",
        actor,
        channel: input.channel,
        messageId: id,
        threadId: input.re ?? id,
        payload: {
          root: input.re === null,
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
          ...(labels.length ? { labels: Object.fromEntries(labels) } : {}),
        },
      },
      now,
    );
    yield* db.run("UPDATE messages SET posted_seq = ?, activity_seq = ? WHERE id = ?", seq, seq, id);
    return { id, warnings: mentions.warnings, created: true, cursor: encodeCursor(seq) };
  });
