import type { SqlReader } from "apps";
import {
  appendEvent,
  encodeCursor,
  resolveMentions,
  validateBlocks,
  validateLabelKey,
  validateLabelValue,
  validateText,
  type Message,
} from "./board.js";
import { BoardError } from "./errors.js";
import type { M } from "./common.js";
import type { Actor } from "./identity.js";
import { deliverMessage } from "./inbox.js";
import { attachFiles } from "./files.js";
import { hiddenChannels, isPrivate, loadAccess, requireAccess, visibleActorClause } from "./access.js";
import { onRootDeleted, onRootEdited } from "./tasks.js";
import { isExternalActor, trustOfMessage } from "./trust.js";
import { deferWake, dropRisk, queueRisk, wakeDeferred } from "./risk.js";

export type PostInput = {
  channel: string;
  re: string | null;
  replyTo: string | null;
  text: string;
  labels?: Readonly<Record<string, string>>;
  blocks?: readonly unknown[];
  files?: readonly string[];
  idempotencyKey?: string;
  /** Keep off every synced platform; on a root, the whole thread. */
  noSync?: boolean;
  /** False for text from another platform, whose @names aren't board handles. */
  resolveMentions?: boolean;
  /**
   * Sync records where an inbound message came from here, given its new id,
   * before it's delivered: delivery judges its trust from that record.
   */
  recordOrigin?: (id: string) => void;
  /** The message is about to become a task's root, so it's scored (risk.ts) like one. */
  task?: boolean;
};

/**
 * The message an earlier write with this idempotency key created, if any.
 * A key names one write: reusing it for another channel or thread fails.
 */
export function findIdempotent(
  sql: SqlReader,
  actor: Actor,
  key: string | undefined,
  where: { channel: string; re: string | null },
): string | undefined {
  if (!key) return undefined;
  const existing = sql
    .exec<{ id: string; channel: string; re: string | null }>(
      "SELECT id, channel, re FROM messages WHERE author = ? AND idempotency_key = ?",
      actor.id,
      key,
    )
    .toArray()[0];
  if (!existing) return undefined;
  if (existing.channel !== where.channel || existing.re !== where.re) {
    throw new BoardError(
      "idempotency_key_reused",
      `The idempotency key "${key}" already posted in another ${where.re === null ? "channel or thread" : "thread"}; use a new key for a new write.`,
    );
  }
  requireAccess(sql, actor, existing.channel, "read");
  return existing.id;
}

/** Insert a root or reply with its labels and mentions. Runs inside a transaction. */
export type Written = ReturnType<typeof insertMessage>;

/** What a post, reply or task's root takes beyond where it goes. */
export type WriteInput = Pick<PostInput, "text" | "labels" | "blocks" | "files" | "noSync" | "idempotencyKey" | "task">;

/** Insert a message at `place`, passing on only the options given. */
export function insertWrite(sql: SqlReader, actor: Actor, place: Pick<PostInput, "channel" | "re" | "replyTo">, input: WriteInput) {
  return insertMessage(sql, actor, {
    ...place,
    text: input.text,
    ...(input.labels ? { labels: input.labels } : {}),
    ...(input.blocks ? { blocks: input.blocks } : {}),
    ...(input.files ? { files: input.files } : {}),
    ...(input.noSync ? { noSync: true } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.task ? { task: true } : {}),
  });
}

/** Posting takes `post` in the channel; setting labels takes `label` too. */
export function requirePost(sql: SqlReader, actor: Actor, channel: string, labels?: Readonly<Record<string, string>>) {
  const access = requireAccess(sql, actor, channel, "post");
  if (Object.keys(labels ?? {}).length) requireAccess(sql, actor, channel, "label", access);
}

/** Start a thread in a validated channel, creating the channel on its first post. */
export function startThread(sql: SqlReader, actor: Actor, channel: string, input: WriteInput) {
  requirePost(sql, actor, channel, input.labels);
  sql.exec("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", channel, actor.id, Date.now());
  return insertWrite(sql, actor, { channel, re: null, replyTo: null }, input);
}

export function insertMessage(sql: SqlReader, actor: Actor, input: PostInput) {
  const existing = findIdempotent(sql, actor, input.idempotencyKey, { channel: input.channel, re: input.re });
  if (existing) return { id: existing, warnings: [], created: false, cursor: "" };
  const labels = Object.entries(input.labels ?? {}).map(
    ([key, value]) => [validateLabelKey(key), validateLabelValue(key, value)] as const,
  );
  const blocks = validateBlocks(input.blocks);
  const text = validateText(input.text, { allowEmpty: (input.files?.length ?? 0) > 0 });
  const mentions =
    input.resolveMentions === false
      ? { text, mentioned: [] as string[], warnings: [] as string[] }
      : resolveMentions(sql, text, mentionScope(sql, actor));
  const id = `msg_${crypto.randomUUID()}`;
  const now = Date.now();
  sql.exec(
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
  if (input.files?.length) attachFiles(sql, actor, id, input.files);
  for (const [key, value] of labels) {
    sql.exec("INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?)", id, key, value);
  }
  for (const mentioned of mentions.mentioned) {
    sql.exec("INSERT OR IGNORE INTO mentions (message_id, actor) VALUES (?, ?)", id, mentioned);
  }
  input.recordOrigin?.(id);
  const thread = input.re ?? id;
  const seq = appendEvent(sql, {
    type: "message.posted",
    actor,
    channel: input.channel,
    messageId: id,
    threadId: thread,
    payload: {
      root: input.re === null,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(labels.length ? { labels: Object.fromEntries(labels) } : {}),
    },
  });
  sql.exec("UPDATE messages SET posted_seq = ?, activity_seq = ? WHERE id = ?", seq, seq, id);
  // Decided once, here: untrusted GitHub content never reaches a profile's inbox.
  const quarantine = isExternalActor(actor.id) && trustOfMessage(sql, id)?.trust !== "trusted";
  // Where risk is enforced, a scorable message wakes no agent until a low score releases it.
  const risk = queueRisk(sql, id, { task: input.task === true });
  const held = risk.queued && risk.enforced && !quarantine;
  if (held) deferWake(sql, id);
  deliverMessage(sql, {
    id,
    thread,
    channel: input.channel,
    author: actor.id,
    seq,
    mentioned: mentions.mentioned,
    quarantine: quarantine || held,
  });
  return { id, warnings: mentions.warnings, created: true, cursor: encodeCursor(seq) };
}

/** The actors a writer can mention: those `actors` lists for them. */
export function mentionScope(sql: SqlReader, actor: Actor) {
  const access = loadAccess(sql, actor);
  return visibleActorClause(access, hiddenChannels(sql, access));
}

/**
 * Announce a new message to `message.posted` subscribers. Executor delivers an
 * event to every subscriber whose filters match, without asking the app, so
 * not emitting is the only way to keep a message from someone:
 * - Subscribers aren't checked against grants, so private channels don't emit.
 * - GitHub content that isn't trusted (trust.ts) doesn't emit, so it wakes no
 *   agent. Members still read it with `read` and `events`.
 * - A message whose wake waits on its risk score (risk.ts) doesn't emit yet;
 *   the scoring mutation emits it when a low score releases it.
 * Called right after the write, so this is decided at ingest, like inbox delivery.
 */
export function emitPosted(ctx: M, actor: Actor, message: Message) {
  if (isPrivate(loadAccess(ctx.sql, "board"), message.channel)) return;
  if (message.provenance.trust !== undefined && message.provenance.trust !== "trusted") return;
  if (wakeDeferred(ctx.sql, message.id)) return;
  const thread = message.re ?? message.id;
  ctx.events.emit(
    "message.posted",
    {
      messageId: message.id,
      thread,
      channel: message.channel,
      root: message.re === undefined,
      actor: actor.id,
      handle: actor.handle,
      cursor: message.cursor,
    },
    { id: message.id, filters: { channel: message.channel, thread, root: message.re === undefined } },
  );
}

type ChangedRow = { id: string; channel: string; re: string | null; revision: number };

/** Record an edit already written to `row`. Editing a task's root holds the task; a scorable message's new revision is scored. */
export function recordEdited(sql: SqlReader, row: ChangedRow, actor: Actor) {
  queueRisk(sql, row.id);
  appendEvent(sql, {
    type: "message.edited",
    actor,
    channel: row.channel,
    messageId: row.id,
    threadId: row.re ?? row.id,
    payload: { revision: row.revision + 1 },
  });
  if (row.re === null) onRootEdited(sql, row.id, actor);
}

/**
 * Tombstone a message: clear its text, blocks, labels, reactions and mentions.
 * Attachments stay stored. Deleting a task's root cancels the task.
 */
export function tombstone(sql: SqlReader, row: ChangedRow, actor: Actor) {
  sql.exec(
    "UPDATE messages SET text = '', blocks = '[]', revision = revision + 1, deleted_at = ?, deleted_by = ? WHERE id = ?",
    Date.now(),
    actor.id,
    row.id,
  );
  for (const table of ["labels", "reactions", "mentions"]) sql.exec(`DELETE FROM ${table} WHERE message_id = ?`, row.id);
  dropRisk(sql, row.id);
  appendEvent(sql, {
    type: "message.deleted",
    actor,
    channel: row.channel,
    messageId: row.id,
    threadId: row.re ?? row.id,
    payload: { revision: row.revision + 1 },
  });
  if (row.re === null) onRootDeleted(sql, row.id, actor);
}
