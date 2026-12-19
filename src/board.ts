import type { Infer, SqlReader } from "apps";
import type * as S from "./schema.js";
import { BoardError } from "./errors.js";
import type { Actor } from "./identity.js";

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

export function validateText(text: string): string {
  if (text.trim() === "") throw new BoardError("empty_text", "A message needs text.");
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
    throw new BoardError("reserved_label", `Labels under "board." belong to the board: "${key}".`);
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

export function decodeCursor(sql: SqlReader, cursor: string): number {
  if (cursor.startsWith("cur_")) {
    const seq = parseInt(cursor.slice(4), 36);
    if (Number.isSafeInteger(seq) && seq >= 0) return seq;
  } else if (cursor.startsWith("msg_")) {
    const row = sql
      .exec<{ posted_seq: number }>("SELECT posted_seq FROM messages WHERE id = ?", cursor)
      .toArray()[0];
    if (row) return row.posted_seq;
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
  if (event.threadId) {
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

export function resolveMentions(sql: SqlReader, text: string): MentionResult {
  const mentioned = new Set<string>();
  const warnings: string[] = [];
  const parts = text.split(CODE);
  const out = parts.map((part, index) => {
    if (index % 2 === 1) return part; // code
    return part.replace(MENTION, (whole, lead: string, target: string) => {
      if (target.startsWith("[")) {
        const id = target.slice(1, -1);
        const known = sql.exec("SELECT 1 FROM actors WHERE id = ?", id).toArray().length > 0;
        if (known) mentioned.add(id);
        else warnings.push(`@[${id}] names no actor on this board; it mentions no one.`);
        return whole;
      }
      const matches = sql
        .exec<{ id: string }>("SELECT id FROM actors WHERE handle_lower = ? LIMIT 2", target.toLowerCase())
        .toArray();
      if (matches.length === 1) {
        mentioned.add(matches[0]!.id);
        return `${lead}@[${matches[0]!.id}]`;
      }
      warnings.push(
        matches.length === 0
          ? `@${target} matches no actor; it stays plain text.`
          : `@${target} matches several actors; use @[actor-id] to pick one.`,
      );
      return whole;
    });
  });
  return { text: out.join(""), mentioned: [...mentioned], warnings };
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
};

export type ActorRef = Infer<typeof S.ActorRef>;
export type Message = Infer<typeof S.Message>;

const MESSAGE_COLUMNS =
  "id, channel, re, reply_to, author, text, blocks, no_sync, revision, posted_seq, created_at, edited_at, deleted_at";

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

/** Load labels, reactions, mentions and authors for rows in a few statements. */
export function hydrate(sql: SqlReader, rows: MessageRow[]): Message[] {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map((row) => row.id));

  const labels = new Map<string, Record<string, string>>();
  for (const l of sql
    .exec<{ message_id: string; key: string; value: string }>(
      "SELECT message_id, key, value FROM labels WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY key",
      ids,
    )
    .toArray()) {
    const bag = labels.get(l.message_id) ?? {};
    bag[l.key] = l.value;
    labels.set(l.message_id, bag);
  }

  const reactions = new Map<string, Map<string, string[]>>();
  const mentionIds = new Map<string, string[]>();
  const actorIds = new Set(rows.map((row) => row.author));
  for (const r of sql
    .exec<{ message_id: string; emoji: string; actor: string }>(
      "SELECT message_id, emoji, actor FROM reactions WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
      ids,
    )
    .toArray()) {
    const byEmoji = reactions.get(r.message_id) ?? new Map<string, string[]>();
    byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.actor]);
    reactions.set(r.message_id, byEmoji);
    actorIds.add(r.actor);
  }
  for (const m of sql
    .exec<{ message_id: string; actor: string }>(
      "SELECT message_id, actor FROM mentions WHERE message_id IN (SELECT value FROM json_each(?))",
      ids,
    )
    .toArray()) {
    mentionIds.set(m.message_id, [...(mentionIds.get(m.message_id) ?? []), m.actor]);
    actorIds.add(m.actor);
  }

  const files = new Map<string, Message["files"]>();
  for (const f of sql
    .exec<{ id: string; message_id: string; name: string; content_type: string; size: number }>(
      "SELECT id, message_id, name, content_type, size FROM files WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
      ids,
    )
    .toArray()) {
    files.set(f.message_id, [...(files.get(f.message_id) ?? []), { id: f.id, name: f.name, contentType: f.content_type, size: f.size }]);
  }

  const syncErrors = new Map(
    sql
      .exec<{ message_id: string; last_error: string | null }>(
        "SELECT message_id, last_error FROM sync_outbox WHERE status = 'failed' AND message_id IN (SELECT value FROM json_each(?))",
        ids,
      )
      .toArray()
      .map((r) => [r.message_id, r.last_error ?? "Delivery failed"]),
  );

  const actors = new Map<string, ActorRef>();
  for (const a of sql
    .exec<{ id: string; handle: string; display_name: string | null }>(
      "SELECT id, handle, display_name FROM actors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify([...actorIds]),
    )
    .toArray()) {
    actors.set(a.id, { id: a.id, handle: a.handle, ...(a.display_name ? { displayName: a.display_name } : {}) });
  }
  const ref = (id: string): ActorRef => actors.get(id) ?? { id, handle: id };
  const handles = new Map([...actors].map(([id, a]) => [id, a.handle]));

  return rows.map((row) => {
    const deleted = row.deleted_at !== null;
    return {
      id: row.id,
      channel: row.channel,
      ...(row.re ? { re: row.re } : {}),
      ...(row.reply_to ? { replyTo: row.reply_to } : {}),
      by: ref(row.author),
      text: deleted ? "" : renderText(row.text, handles),
      labels: labels.get(row.id) ?? {},
      reactions: [...(reactions.get(row.id) ?? new Map<string, string[]>())].map(([emoji, by]) => ({
        emoji,
        by: by.map((id) => ref(id).handle),
      })),
      mentions: (mentionIds.get(row.id) ?? []).map(ref),
      blocks: deleted ? [] : (JSON.parse(row.blocks) as Message["blocks"]),
      files: deleted ? [] : (files.get(row.id) ?? []),
      ...(row.no_sync ? { noSync: true } : {}),
      ...(syncErrors.has(row.id) ? { syncError: syncErrors.get(row.id)! } : {}),
      revision: row.revision,
      deleted,
      cursor: encodeCursor(row.posted_seq),
      createdAt: new Date(row.created_at).toISOString(),
      ...(row.edited_at ? { editedAt: new Date(row.edited_at).toISOString() } : {}),
    };
  });
}

export function hydrateOne(sql: SqlReader, id: string): Message {
  return hydrate(sql, [getMessageRow(sql, id)])[0]!;
}
