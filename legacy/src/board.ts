import type { Infer, SqlReader, SqlRow } from "apps";
import type * as S from "./schema.js";
import { BoardError } from "./errors.js";
import { leaseLapsedSql } from "./task-state.js";
import { isProfileId, type Actor } from "./identity.js";
import { externalActorSql, isExternalActor, trustOf, type MessageTrust } from "./trust.js";
import { riskOf } from "./risk.js";

// ---------------------------------------------------------------------------
// Validation

const CHANNEL = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;
const LABEL_KEY = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const MAX_TEXT = 10_000;

export function validateChannel(path: string): string {
  const channel = path.trim();
  if (!CHANNEL.test(channel)) {
    throw new BoardError(
      "invalid_channel",
      `Channel paths are segments of lowercase letters, numbers, _ and -, separated by /: "${path}".`,
    );
  }
  return channel;
}

/** Text can be empty only on a message with attachments. */
export function validateText(text: string, { allowEmpty = false } = {}): string {
  if (text.trim() === "" && !allowEmpty) throw new BoardError("empty_text", "A message needs text, or files.");
  if (text.length > MAX_TEXT) {
    throw new BoardError("text_too_long", `Text is limited to ${MAX_TEXT} characters.`);
  }
  return text;
}

export function validateLabelKey(key: string, { allowReserved = false } = {}): string {
  if (!LABEL_KEY.test(key)) {
    throw new BoardError(
      "invalid_label",
      `Label keys use lowercase letters, numbers, _, . and -, start with a letter or number, and are at most 64 characters: "${key}".`,
    );
  }
  if (!allowReserved && key.startsWith("board.")) {
    throw new BoardError(
      "reserved_label",
      key === "board.task"
        ? `"board.task" is a task's state and belongs to the board; change it with the tasks tools (tasks.claim, tasks.complete, tasks.fail, tasks.block, tasks.unblock, tasks.reopen, tasks.cancel).`
        : `Labels under "board." belong to the board: "${key}".`,
    );
  }
  return key;
}

export function validateLabelValue(key: string, value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new BoardError("invalid_label", `The value of "${key}" has a control character such as a newline.`);
  }
  if (new TextEncoder().encode(value).length > 256) {
    throw new BoardError("invalid_label", `The value of "${key}" is over 256 bytes; keep details in the thread.`);
  }
  return value;
}

/**
 * Structured data on a message: each block is `{ schema, version, data }`,
 * such as `{ schema: "sandbox", version: 1, data: {...} }`.
 */
export function validateBlocks(blocks: readonly unknown[] | undefined): unknown[] {
  if (!blocks) return [];
  return blocks.map((block, index) => {
    const b = block as { schema?: unknown; version?: unknown; data?: unknown } | null;
    const ok =
      typeof b === "object" &&
      b !== null &&
      !Array.isArray(b) &&
      Object.keys(b).every((k) => k === "schema" || k === "version" || k === "data") &&
      typeof b.schema === "string" &&
      /^[a-z0-9][a-z0-9_.\/-]{0,63}$/i.test(b.schema) &&
      typeof b.version === "number" &&
      Number.isSafeInteger(b.version) &&
      b.version >= 1 &&
      "data" in b;
    if (!ok) {
      throw new BoardError(
        "invalid_blocks",
        `Block ${index + 1} must be { schema, version, data }, such as { "schema": "sandbox", "version": 1, "data": {...} }.`,
      );
    }
    return { schema: b!.schema, version: b!.version, data: b!.data };
  });
}

// ---------------------------------------------------------------------------
// Labels in SQL. A claimed task whose lease ran out reads as `board.task=ready`
// even before the sweep records it.

/** Now in epoch ms, in SQL, so a query needs no extra binding. */
export const NOW_MS_SQL = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

/** A label row's value as callers see it, over a `labels` alias. */
export function labelValueSql(alias: string): string {
  return `(CASE WHEN ${alias}.key = 'board.task' AND ${alias}.value = 'claimed' AND EXISTS (
    SELECT 1 FROM tasks lt WHERE lt.id = ${alias}.message_id AND ${leaseLapsedSql("lt", NOW_MS_SQL)})
    THEN 'ready' ELSE ${alias}.value END)`;
}

/** Parse a filter such as `state`, `state=open` or `state=open|draft`. */
export function parseLabelFilter(raw: string): { key: string; values: string[] | null } {
  const eq = raw.indexOf("=");
  const key = validateLabelKey(eq === -1 ? raw : raw.slice(0, eq), { allowReserved: true });
  return { key, values: eq === -1 ? null : raw.slice(eq + 1).split("|") };
}

/** SQL true when one of the messages has a label matching the filter. */
export function labelFilterSql(raw: string, messageIds: string[]): { sql: string; bindings: string[] } {
  const { key, values } = parseLabelFilter(raw);
  return {
    sql: `EXISTS (SELECT 1 FROM labels lf WHERE lf.message_id IN (${messageIds.join(", ")}) AND lf.key = ?
            AND (? = '*' OR ${labelValueSql("lf")} IN (SELECT value FROM json_each(?))))`,
    bindings: [key, values === null ? "*" : "", JSON.stringify(values ?? [])],
  };
}

// ---------------------------------------------------------------------------
// GitHub outbox statuses, shared by sync.ts (which moves them) and hydrate
// (which reports failures).

/**
 * A queued reply's place in `sync_outbox.status`:
 *   pending  due at `next_at`: new, or waiting to retry after a failed attempt
 *   sending  claimed by a send; `next_at` is when a crashed send's claim lapses
 *   done     on GitHub: sent, or found already copied
 *   failed   gave up after its last attempt (sync.ts); `last_error` says why
 *   dropped  no longer wanted there: deleted, unlinked, or replies no longer sent
 * pending → sending → done | dropped | pending (retry) | failed. A lapsed
 * sending is claimed again. Unlinking a repository deletes pending and sending rows.
 */
export type OutboxStatus = "pending" | "sending" | "done" | "failed" | "dropped";

/** A status as an SQL literal. */
export const outboxSql = (status: OutboxStatus) => `'${status}'`;
/** SQL list of the statuses a send may still claim. */
export const OUTBOX_DUE_SQL = (["pending", "sending"] as const satisfies readonly OutboxStatus[]).map(outboxSql).join(", ");

// ---------------------------------------------------------------------------
// Channel selectors: "dev" is one channel, "www/" is www and its subtree.
// Range comparisons instead of LIKE, whose patterns are capped at 50 bytes.

export type ChannelSelector = { sql: string; bindings: string[] };

export function channelSelector(column: string, target: string | undefined): ChannelSelector {
  if (target === undefined || target === "" || target === "/") return { sql: "1", bindings: [] };
  if (target.endsWith("/")) {
    const base = validateChannel(target.slice(0, -1));
    return {
      sql: `(${column} = ? OR (${column} >= ? AND ${column} < ?))`,
      bindings: [base, `${base}/`, `${base}0`],
    };
  }
  return { sql: `${column} = ?`, bindings: [validateChannel(target)] };
}

// ---------------------------------------------------------------------------
// Cursors. Opaque to callers: pass them back exactly as returned.

export function encodeCursor(seq: number): string {
  return `cur_${seq.toString(36)}`;
}

/** A cursor, or a message id the caller can read (`canRead` decides by channel). */
export function decodeCursor(sql: SqlReader, cursor: string, canRead: (channel: string) => boolean): number {
  if (cursor.startsWith("cur_")) {
    const seq = parseInt(cursor.slice(4), 36);
    if (Number.isSafeInteger(seq) && seq >= 0) return seq;
  } else if (cursor.startsWith("msg_")) {
    const row = sql
      .exec<{ posted_seq: number; channel: string }>("SELECT posted_seq, channel FROM messages WHERE id = ?", cursor)
      .toArray()[0];
    if (row && canRead(row.channel)) return row.posted_seq;
    throw new BoardError("message_not_found", `No message ${cursor}.`);
  }
  throw new BoardError("invalid_cursor", `Not a cursor or message id: "${cursor}".`);
}

export function headSeq(sql: SqlReader): number {
  return sql.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").one().seq;
}

// ---------------------------------------------------------------------------
// Event log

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
export function appendEvent(sql: SqlReader, event: EventInput): number {
  const { seq } = sql
    .exec<{ seq: number }>(
      `INSERT INTO events (type, channel, message_id, thread_id, actor, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
      event.type,
      event.channel ?? null,
      event.messageId ?? null,
      event.threadId ?? null,
      event.actor.id,
      JSON.stringify(event.payload ?? {}),
      Date.now(),
    )
    .one();
  if (event.threadId && event.bump !== false) {
    sql.exec("UPDATE messages SET activity_seq = ? WHERE id = ?", seq, event.threadId);
  }
  return seq;
}

// ---------------------------------------------------------------------------
// Reactions: one normalized name per emoji, so 👍 and :thumbs_up: match.

const EMOJI: Record<string, string> = {
  "👍": "thumbs_up",
  "👎": "thumbs_down",
  "👀": "eyes",
  "❤️": "heart",
  "❤": "heart",
  "🎉": "tada",
  "✅": "white_check_mark",
  "❌": "x",
  "🚀": "rocket",
  "😄": "smile",
  "😂": "joy",
  "🙏": "pray",
  "🔥": "fire",
  "🤔": "thinking",
  "💯": "100",
  "👏": "clap",
  "⚠️": "warning",
};
const EMOJI_ALIASES: Record<string, string> = { "+1": "thumbs_up", thumbsup: "thumbs_up", "-1": "thumbs_down", thumbsdown: "thumbs_down" };

export function normalizeEmoji(raw: string): string {
  const trimmed = raw.trim();
  if (EMOJI[trimmed]) return EMOJI[trimmed];
  const name = trimmed.replace(/^:|:$/g, "").toLowerCase();
  if (EMOJI_ALIASES[name]) return EMOJI_ALIASES[name];
  if (/^[a-z0-9_+-]{1,64}$/.test(name)) return name;
  if (trimmed.length > 0 && trimmed.length <= 16) return trimmed; // other emoji, stored as-is
  throw new BoardError("invalid_emoji", `Not an emoji or emoji name: "${raw}".`);
}

// ---------------------------------------------------------------------------
// Mentions. "@handle" naming exactly one actor becomes "@[actor-id]" in the
// stored text; anything else stays plain text and warns. Code spans and code
// blocks never mention.

const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
const MENTION = /(^|[^\w@/])@(\[[^\]\s]+\]|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9-]*)?)/gi;

export type MentionResult = { text: string; mentioned: string[]; warnings: string[] };

type Visible = { sql: string; bindings: string[] };
type Found = { mentioned: Set<string>; warnings: string[] };

/** `@[actor-id]`: kept as written, a mention when the id is a visible actor. */
function mentionById(sql: SqlReader, visible: Visible, whole: string, target: string, found: Found): string {
  const id = target.slice(1, -1);
  const known = sql.exec(`SELECT 1 FROM actors a WHERE a.id = ? AND ${visible.sql}`, id, ...visible.bindings).toArray().length > 0;
  if (known) found.mentioned.add(id);
  else found.warnings.push(`@[${id}] names no actor on this board; it mentions no one.`);
  return whole;
}

/** `@handle`: stored by id when it names exactly one visible actor, else left as plain text. */
function mentionByHandle(sql: SqlReader, visible: Visible, whole: string, lead: string, target: string, found: Found): string {
  const matches = sql
    .exec<{ id: string }>(
      `SELECT a.id FROM actors a WHERE a.handle_lower = ? AND ${visible.sql} LIMIT 2`,
      target.toLowerCase(),
      ...visible.bindings,
    )
    .toArray();
  if (matches.length === 1) {
    found.mentioned.add(matches[0]!.id);
    return `${lead}@[${matches[0]!.id}]`;
  }
  found.warnings.push(
    matches.length === 0
      ? `@${target} matches no actor; it stays plain text.`
      : `@${target} matches several actors; use @[actor-id] to pick one.`,
  );
  return whole;
}

/**
 * Resolve mentions among the actors the writer can see (`visible`, SQL over
 * alias `a`), so a write never reveals an actor `actors` wouldn't list.
 */
export function resolveMentions(sql: SqlReader, text: string, visible: Visible = { sql: "1", bindings: [] }): MentionResult {
  const found: Found = { mentioned: new Set<string>(), warnings: [] };
  const resolve = (whole: string, lead: string, target: string) =>
    target.startsWith("[") ? mentionById(sql, visible, whole, target, found) : mentionByHandle(sql, visible, whole, lead, target, found);
  // Odd parts are code, where nothing is a mention.
  const out = text.split(CODE).map((part, index) => (index % 2 === 1 ? part : part.replace(MENTION, resolve)));
  return { text: out.join(""), mentioned: [...found.mentioned], warnings: found.warnings };
}

export function renderText(stored: string, handles: Map<string, string>): string {
  return stored.replace(/@\[([^\]\s]+)\]/g, (whole, id: string) => {
    const handle = handles.get(id);
    return handle ? `@${handle}` : whole;
  });
}

// ---------------------------------------------------------------------------
// Reading messages

type MessageRow = {
  id: string;
  channel: string;
  re: string | null;
  reply_to: string | null;
  author: string;
  text: string;
  blocks: string;
  no_sync: number;
  revision: number;
  posted_seq: number;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  deleted_by: string | null;
};

export type ActorRef = Infer<typeof S.ActorRef>;
export type Author = Infer<typeof S.Author>;
export type Message = Infer<typeof S.Message>;
export type Provenance = Infer<typeof S.Provenance>;

// ---------------------------------------------------------------------------
// Provenance: who wrote something and where it came from. Executor can't tell
// a person from an agent, so this names the identity that acted, never which.

/** The board's own actor, BOARD_ACTOR in common.ts (which imports this file). */
const SYSTEM_ACTOR_ID = "board";

/**
 * A message's GitHub original, from `sync_copies`. The table has no direction:
 * a row is inbound when the message's author is a GitHub actor, since sync
 * only writes as GitHub users and only copies out messages written on the board.
 */
export type InboundCopy = { repo: string; kind: string; external_id: number; url: string | null };

export function provenanceOf(
  actor: { id: string; principal?: string | null; profile?: string | null },
  revision: number,
  copy?: InboundCopy | Pick<Provenance, "repository" | "externalId" | "url">,
  trust?: MessageTrust,
): Provenance {
  const external = isExternalActor(actor.id);
  const actorKind = actor.id === SYSTEM_ACTOR_ID ? "system" : external ? "external" : actor.profile ? "profile" : "principal";
  const origin = external ? { origin: "github", ...githubWhere(copy), ...(trust ?? {}) } : { origin: "board" };
  return { actorKind, ...origin, actorId: actor.id, ...(actor.principal ? { principal: actor.principal } : {}), revision };
}

/** Where on GitHub: from a `sync_copies` row, or another provenance's. */
function githubWhere(copy: Parameters<typeof provenanceOf>[2]): Pick<Provenance, "repository" | "externalId" | "url"> {
  if (!copy) return {};
  const [repository, externalId, url] =
    "repo" in copy ? [copy.repo, `${copy.kind}:${copy.external_id}`, copy.url] : [copy.repository, copy.externalId, copy.url];
  return { ...(repository ? { repository } : {}), ...(externalId ? { externalId } : {}), ...(url ? { url } : {}) };
}

const MESSAGE_COLUMNS =
  "id, channel, re, reply_to, author, text, blocks, no_sync, revision, posted_seq, created_at, edited_at, deleted_at, deleted_by";

export function getMessageRow(sql: SqlReader, id: string): MessageRow {
  const row = sql
    .exec<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`, id)
    .toArray()[0];
  if (!row) throw new BoardError("message_not_found", `No message ${id}.`);
  return row;
}

export function messageRows(sql: SqlReader, where: string, ...bindings: (string | number | null)[]): MessageRow[] {
  return sql.exec<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${where}`, ...bindings).toArray();
}

/** Group rows by their message, mapping each to a value, in row order. */
function byMessage<R extends { message_id: string }, V>(rows: R[], value: (row: R) => V): Map<string, V[]> {
  const out = new Map<string, V[]>();
  for (const row of rows) out.set(row.message_id, [...(out.get(row.message_id) ?? []), value(row)]);
  return out;
}

/** Actors by id, as a reference and as an author. */
function loadActors(sql: SqlReader, ids: Set<string>) {
  const actors = new Map<string, ActorRef>();
  const authors = new Map<string, Author>();
  for (const a of sql
    .exec<{ id: string; handle: string; display_name: string | null; principal: string; profile: string | null }>(
      "SELECT id, handle, display_name, principal, profile FROM actors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify([...ids]),
    )
    .toArray()) {
    const ref = { id: a.id, handle: a.handle, ...(a.display_name ? { displayName: a.display_name } : {}) };
    actors.set(a.id, ref);
    authors.set(a.id, { ...ref, principal: a.principal, ...(a.profile ? { profile: a.profile } : {}) });
  }
  return { actors, authors };
}

/** A message's reactions, one entry per emoji in the order first used. */
function groupReactions(rows: { emoji: string; actor: string }[], handle: (id: string) => string): Message["reactions"] {
  const byEmoji = new Map<string, string[]>();
  for (const r of rows) byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.actor]);
  return [...byEmoji].map(([emoji, by]) => ({ emoji, by: by.map(handle) }));
}

/**
 * Who a read is for, as an actor id. A profile (`isProfileId`: written with
 * `as`, so an agent by the board's convention) reads denounced GitHub content
 * withheld; a principal, or the board itself, reads everything.
 */
export type Viewer = string;

/** Whether `viewer` reads this message's text and blocks withheld. */
const withheldFor = (viewer: Viewer, trust: MessageTrust | undefined) => trust?.trust === "denounced" && isProfileId(viewer);

/** Load labels, reactions, mentions and authors for rows in a few statements, as `viewer` may read them. */
export function hydrate(sql: SqlReader, rows: MessageRow[], viewer: Viewer): Message[] {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map((row) => row.id));
  const select = <R extends SqlRow>(query: string) => sql.exec<R>(query, ids).toArray();

  const labelRows = select<{ message_id: string; key: string; value: string }>(
    `SELECT l.message_id, l.key, ${labelValueSql("l")} AS value FROM labels l
     WHERE l.message_id IN (SELECT value FROM json_each(?)) ORDER BY l.key`,
  );
  const reactionRows = select<{ message_id: string; emoji: string; actor: string }>(
    "SELECT message_id, emoji, actor FROM reactions WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
  );
  const mentionRows = select<{ message_id: string; actor: string }>(
    "SELECT message_id, actor FROM mentions WHERE message_id IN (SELECT value FROM json_each(?))",
  );
  const fileRows = select<{ id: string; message_id: string; name: string; content_type: string; size: number }>(
    "SELECT id, message_id, name, content_type, size FROM files WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
  );
  const syncErrorRows = select<{ message_id: string; last_error: string | null }>(
    // A later delivery that succeeds clears the error (sync.ts).
    `SELECT message_id, last_error FROM sync_outbox WHERE status = ${outboxSql("failed")} AND last_error IS NOT NULL AND message_id IN (SELECT value FROM json_each(?))`,
  );

  const labels = byMessage(labelRows, (l) => [l.key, l.value] as const);
  const reactions = byMessage(reactionRows, (r) => r);
  const mentionIds = byMessage(mentionRows, (m) => m.actor);
  const files = byMessage(fileRows, (f) => ({ id: f.id, name: f.name, contentType: f.content_type, size: f.size }));
  const syncErrors = new Map(syncErrorRows.map((r) => [r.message_id, r.last_error!]));
  const inbound = new Map(
    select<InboundCopy & { message_id: string }>(
      `SELECT c.message_id, c.repo, c.kind, c.external_id, c.url FROM sync_copies c JOIN messages m ON m.id = c.message_id
       WHERE c.provider = 'github' AND ${externalActorSql("m.author")} AND c.message_id IN (SELECT value FROM json_each(?))`,
    ).map((c) => [c.message_id, c]),
  );
  const trust = trustOf(sql, [...inbound.keys()]);
  const risk = riskOf(sql, rows);

  const { actors, authors } = loadActors(
    sql,
    new Set([...rows.map((row) => row.author), ...rows.flatMap((row) => (row.deleted_by ? [row.deleted_by] : [])), ...reactionRows.map((r) => r.actor), ...mentionRows.map((m) => m.actor)]),
  );
  const ref = (id: string): ActorRef => actors.get(id) ?? { id, handle: id };
  const handles = new Map([...actors].map(([id, a]) => [id, a.handle]));

  return rows.map((row) => {
    const deleted = row.deleted_at !== null;
    const by = authors.get(row.author) ?? { id: row.author, handle: row.author, principal: row.author };
    const provenance = provenanceOf(by, row.revision, inbound.get(row.id), trust.get(row.id));
    const withheld = withheldFor(viewer, trust.get(row.id));
    return {
      id: row.id,
      channel: row.channel,
      ...(row.re ? { re: row.re } : {}),
      ...(row.reply_to ? { replyTo: row.reply_to } : {}),
      by,
      // Every message that came in through sync is by a GitHub user.
      ...(row.author.startsWith("github:") ? { from: "github" } : {}),
      text: deleted || withheld ? "" : renderText(row.text, handles),
      labels: Object.fromEntries(labels.get(row.id) ?? []),
      reactions: groupReactions(reactions.get(row.id) ?? [], (id) => ref(id).handle),
      mentions: (mentionIds.get(row.id) ?? []).map(ref),
      blocks: deleted || withheld ? [] : (JSON.parse(row.blocks) as Message["blocks"]),
      // A file is attached by the message's author, in the same write.
      files: deleted ? [] : (files.get(row.id) ?? []).map((f) => ({ ...f, provenance })),
      ...(row.no_sync ? { noSync: true } : {}),
      ...(syncErrors.has(row.id) ? { syncError: syncErrors.get(row.id)! } : {}),
      revision: row.revision,
      deleted,
      ...(deleted && row.deleted_by && row.deleted_by !== row.author ? { deletedBy: ref(row.deleted_by) } : {}),
      ...(withheld ? { withheld: true } : {}),
      cursor: encodeCursor(row.posted_seq),
      createdAt: new Date(row.created_at).toISOString(),
      ...(row.edited_at ? { editedAt: new Date(row.edited_at).toISOString() } : {}),
      provenance,
      ...(risk.has(row.id) ? { risk: risk.get(row.id)! } : {}),
    };
  });
}

export function hydrateOne(sql: SqlReader, id: string, viewer: Viewer): Message {
  return hydrate(sql, [getMessageRow(sql, id)], viewer)[0]!;
}
