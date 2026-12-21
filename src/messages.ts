/**
 * Writing messages: posts and replies, with their labels, mentions and the
 * event that records them. Everything here runs inside the write's
 * transaction (acting.ts `transactAs`).
 *
 * Files attach after the insert, sync records an inbound message's origin,
 * then GitHub trust and the risk queue decide whether the message wakes
 * agents: inbox delivery, then `message.posted` (posted.ts), in the same
 * transaction.
 */
import { Effect } from "effect";
import { hiddenChannels, loadAccess, requireAccess, visibleActorClause, type Access } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, pure, type BoardError } from "./errors.ts";
import { attachFiles } from "./files.ts";
import { isExternalActor } from "./hydrate.ts";
import type { Actor } from "./identity.ts";
import { deliverMessage } from "./inbox/deliver.ts";
import { appendEvent, encodeCursor } from "./log.ts";
import { resolveMentions } from "./mentions.ts";
import { announcePosted } from "./posted.ts";
import { deferWake, queueRisk } from "./risk/queue.ts";
import { trustOfMessage } from "./trust.ts";
import { validateBlocks, validateLabelKey, validateLabelValue, validateText } from "./validate.ts";

export type PostInput = {
  channel: string;
  re: string | null;
  replyTo: string | null;
  text: string;
  labels?: Readonly<Record<string, string>> | undefined;
  blocks?: readonly unknown[] | undefined;
  files?: readonly string[] | undefined;
  idempotencyKey?: string | undefined;
  /** Keep off every synced platform; on a root, the whole thread. */
  noSync?: boolean | undefined;
  /** False for text from another platform, whose @names aren't board handles. */
  resolveMentions?: boolean | undefined;
  /** The message is about to become a task's root, so it's scored (risk) like one. */
  task?: boolean | undefined;
  /** When posting from a due schedule, its own id so its reserved files attach cleanly. */
  scheduleId?: string | undefined;
  /**
   * Sync records where an inbound message came from here, given its new id,
   * before it's delivered: delivery judges its trust from that record.
   */
  recordOrigin?: ((id: string) => Effect.Effect<void>) | undefined;
};

/** What a post, reply or task's root takes beyond where it goes. */
export type WriteInput = Pick<PostInput, "text" | "labels" | "blocks" | "files" | "noSync" | "idempotencyKey" | "task">;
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
    const access = yield* requireAccess(db, actor, existing.channel, "post");
    if (where.re !== null) yield* requireAccess(db, actor, existing.channel, "read", access);
    return existing.id;
  });

/** Posting takes `post` in the channel; setting labels takes `label` too. */
export const requirePost = (db: Db, actor: Actor, channel: string, labels?: Readonly<Record<string, string>>, loaded?: Access) =>
  Effect.gen(function* () {
    const access = yield* requireAccess(db, actor, channel, "post", loaded);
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
    text: validateText(input.text, { allowEmpty: (input.files?.length ?? 0) > 0 }),
  }));

/**
 * Decide, once and here, whether the new message wakes agents, deliver it
 * to the inboxes it reaches, and announce it. Untrusted GitHub content never
 * reaches a profile's inbox or emits `message.posted`; where risk is
 * enforced, a scorable message waits for its score to do either.
 */
const wake = (db: Db, actor: Actor, input: PostInput, id: string, seq: number, mentioned: string[], now: number) =>
  Effect.gen(function* () {
    const quarantine = isExternalActor(actor.id) && (yield* trustOfMessage(db, id))?.trust !== "trusted";
    const risk = yield* queueRisk(db, id, now, { task: input.task === true });
    const held = risk.queued && risk.enforced && !quarantine;
    if (held) yield* deferWake(db, id);
    const thread = input.re ?? id;
    const delivery = { id, thread, channel: input.channel, author: actor.id, seq, mentioned, quarantine: quarantine || held };
    yield* deliverMessage(db, delivery, now);
    if (!quarantine && !held) yield* announcePosted(db, id, now);
  });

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
    if (input.files?.length) yield* attachFiles(db, actor, id, input.files, input.scheduleId);
    if (input.recordOrigin) yield* input.recordOrigin(id);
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
    yield* wake(db, actor, input, id, seq, mentions.mentioned, now);
    return { id, warnings: mentions.warnings, created: true, cursor: encodeCursor(seq) };
  });
