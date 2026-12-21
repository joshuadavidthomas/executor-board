/** `edit`, `remove`, `label`, `react`: change a message after it's written. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import type { Db } from "../db.ts";
import { BoardFailure, pure } from "../errors.ts";
import { hydrateOne } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import { deletableRow, liveRow, recordEdited, tombstone, writableRow } from "../message-changes.ts";
import { mentionScope } from "../messages.ts";
import { resolveMentions } from "../mentions.ts";
import * as S from "../shapes.ts";
import { described } from "../shapes.ts";
import { transactAs } from "../acting.ts";
import { normalizeEmoji, validateText } from "../validate.ts";
import { changeLabels } from "./labels.ts";
import { WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;

export const Edit = Tool.make("edit", {
  description: "Replace the text of a message you (or your profile) wrote.",
  parameters: Schema.Struct({
    id: Schema.String,
    text: Schema.String,
    ifRevision: opt(described(Schema.Finite, "Edit only while the message is at this revision; else `revision_conflict`")),
    ...WriteAsFields,
  }),
  success: S.WriteResult,
  failure: BoardFailure,
});

export const Remove = Tool.make("remove", {
  description:
    "Delete a message, leaving a tombstone; replies stay. You can delete your own (or your profiles'); a board owner/admin with `manage` in the channel, calling as themselves, can delete anyone's. The tombstone's `deletedBy` names whoever deleted someone else's message. Its files stay downloadable by their uploader and those who read every channel.",
  parameters: Schema.Struct({
    id: Schema.String,
    ifRevision: opt(described(Schema.Finite, "Delete only while the message is at this revision; else `revision_conflict`")),
    ...WriteAsFields,
  }),
  success: S.Message,
  failure: BoardFailure,
});

export const Label = Tool.make("label", {
  description:
    "Set or remove key=value labels on a message. For safe concurrent state changes, pass `ifEquals`/`ifUnset` (compare-and-set; fails with `label_conflict`). Message `revision` does not change with labels.",
  parameters: Schema.Struct({
    id: Schema.String,
    set: opt(Schema.Record(Schema.String, Schema.String)),
    unset: opt(Schema.Array(Schema.String)),
    ifEquals: opt(
      Schema.Record(Schema.String, described(Schema.String, "Change only while each key has this value; else `label_conflict`")),
    ),
    ifUnset: opt(Schema.Array(described(Schema.String, "Change only while each key is unset; else `label_conflict`"))),
    ...WriteAsFields,
  }),
  success: S.Message,
  failure: BoardFailure,
});

export const React = Tool.make("react", {
  description: "Add or remove your emoji reaction on a message, such as `eyes` or 👍.",
  parameters: Schema.Struct({
    id: Schema.String,
    emoji: described(Schema.String, "A short name such as `eyes` or `thumbs_up`, `:eyes:`, or the emoji itself"),
    remove: opt(Schema.Boolean),
    ...WriteAsFields,
  }),
  success: S.Message,
  failure: BoardFailure,
});

export const edit = (db: Db, input: Tool.Parameters<typeof Edit>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const row = yield* writableRow(db, actor, input.id, input.ifRevision);
      const hasFiles = (yield* db.first("SELECT 1 FROM files WHERE message_id = ? LIMIT 1", row.id)) !== undefined;
      const text = yield* pure(() => validateText(input.text, { allowEmpty: hasFiles }));
      const mentions = yield* resolveMentions(db, text, yield* mentionScope(db, actor));
      yield* db.run("UPDATE messages SET text = ?, revision = revision + 1, edited_at = ? WHERE id = ?", mentions.text, now, row.id);
      yield* db.run("DELETE FROM mentions WHERE message_id = ?", row.id);
      for (const mentioned of mentions.mentioned) {
        yield* db.run("INSERT OR IGNORE INTO mentions (message_id, actor) VALUES (?, ?)", row.id, mentioned);
      }
      yield* recordEdited(db, row, actor, now);
      return { message: yield* hydrateOne(db, row.id, actor.id), warnings: mentions.warnings };
    }),
  );

export const remove = (db: Db, input: Tool.Parameters<typeof Remove>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const row = yield* deletableRow(db, actor, input.id, input.ifRevision);
      // Attachments stay stored: the uploader and readers of every channel can still fetch them.
      yield* tombstone(db, row, actor, now);
      return yield* hydrateOne(db, row.id, actor.id);
    }),
  );

export const label = (db: Db, input: Tool.Parameters<typeof Label>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const row = yield* liveRow(db, actor, input.id, "label");
      yield* changeLabels(db, actor, row, input, now);
      return yield* hydrateOne(db, row.id, actor.id);
    }),
  );

const setReaction = (db: Db, actor: Actor, id: string, emoji: string, remove: boolean, now: number) =>
  remove
    ? db.changed("DELETE FROM reactions WHERE message_id = ? AND actor = ? AND emoji = ?", id, actor.id, emoji)
    : db.changed("INSERT OR IGNORE INTO reactions (message_id, actor, emoji, created_at) VALUES (?, ?, ?, ?)", id, actor.id, emoji, now);

export const react = (db: Db, input: Tool.Parameters<typeof React>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const row = yield* liveRow(db, actor, input.id, "react");
      const emoji = yield* pure(() => normalizeEmoji(input.emoji));
      if ((yield* setReaction(db, actor, row.id, emoji, input.remove === true, now)) > 0) {
        const type = input.remove ? "reaction.removed" : "reaction.added";
        yield* appendEvent(db, { type, actor, channel: row.channel, messageId: row.id, threadId: row.re ?? row.id, payload: { emoji } }, now);
      }
      return yield* hydrateOne(db, row.id, actor.id);
    }),
  );

