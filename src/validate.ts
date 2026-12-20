/**
 * Validation of what callers send: channel paths, text, labels, blocks and
 * emoji. Plain functions that throw a BoardError; Effect code calls them
 * through `pure` (errors.ts), or lets the tool's edge turn the throw into
 * the caller's failure.
 */
import { boardError } from "./errors.ts";

const CHANNEL = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;
const LABEL_KEY = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const MAX_TEXT = 10_000;

export function validateChannel(path: string): string {
  const channel = path.trim();
  if (!CHANNEL.test(channel)) {
    throw boardError(
      "invalid_channel",
      `Channel paths are segments of lowercase letters, numbers, _ and -, separated by /: "${path}".`,
    );
  }
  return channel;
}

/** Text can be empty only on a message with attachments. */
export function validateText(text: string, { allowEmpty = false } = {}): string {
  if (text.trim() === "" && !allowEmpty) throw boardError("empty_text", "A message needs text, or files.");
  if (text.length > MAX_TEXT) {
    throw boardError("text_too_long", `Text is limited to ${MAX_TEXT} characters.`);
  }
  return text;
}

export function validateLabelKey(key: string, { allowReserved = false } = {}): string {
  if (!LABEL_KEY.test(key)) {
    throw boardError(
      "invalid_label",
      `Label keys use lowercase letters, numbers, _, . and -, start with a letter or number, and are at most 64 characters: "${key}".`,
    );
  }
  if (!allowReserved && key.startsWith("board.")) {
    throw boardError(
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
    throw boardError("invalid_label", `The value of "${key}" has a control character such as a newline.`);
  }
  if (new TextEncoder().encode(value).length > 256) {
    throw boardError("invalid_label", `The value of "${key}" is over 256 bytes; keep details in the thread.`);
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
      throw boardError(
        "invalid_blocks",
        `Block ${index + 1} must be { schema, version, data }, such as { "schema": "sandbox", "version": 1, "data": {...} }.`,
      );
    }
    return { schema: b!.schema, version: b!.version, data: b!.data };
  });
}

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
  throw boardError("invalid_emoji", `Not an emoji or emoji name: "${raw}".`);
}

