/**
 * Changing a message after it's written: who may, and what an edit or a
 * delete records. Runs inside the change's transaction.
 */
import { Effect } from "effect";
import { can, isBoardOwner, loadAccess, requireAccess, type Permission } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import { getMessageRow, type MessageRow } from "./hydrate.ts";
import { canModify, type Actor } from "./identity.ts";
import { appendEvent } from "./log.ts";
import { dropRisk, queueRisk } from "./risk/queue.ts";
import { onRootDeleted, onRootEdited } from "./tasks/hooks.ts";

/** A message that isn't deleted, in a channel where `actor` has `permission`. */
export const liveRow = (db: Db, actor: Actor, id: string, permission: Permission): Effect.Effect<MessageRow, BoardError> =>
  Effect.gen(function* () {
    const row = yield* getMessageRow(db, id);
    yield* requireAccess(db, actor, row.channel, permission);
    if (row.deleted_at !== null) return yield* boardError("message_deleted", `${row.id} was deleted.`);
    return row;
  });

const requireRevision = (row: MessageRow, ifRevision: number | undefined) =>
  ifRevision !== undefined && row.revision !== ifRevision
    ? Effect.fail(boardError("revision_conflict", `${row.id} is at revision ${row.revision}, not ${ifRevision}.`))
    : Effect.void;

/** A message `actor` may change: theirs, not deleted, in a channel they can post to, and at `ifRevision` when given. */
export const writableRow = (db: Db, actor: Actor, id: string, ifRevision?: number) =>
  Effect.gen(function* () {
    const row = yield* liveRow(db, actor, id, "post");
    if (!canModify(actor, row.author)) {
      return yield* boardError("not_author", `Only ${row.author} (or its principal) can change ${row.id}.`);
    }
    yield* requireRevision(row, ifRevision);
    return row;
  });

/**
 * A message `actor` may delete: one they may change, or anyone's in a channel
 * where a board owner has `manage`, as themselves (the spec's moderation).
 * Editing stays author-only.
 */
export const deletableRow = (db: Db, actor: Actor, id: string, ifRevision?: number) =>
  Effect.gen(function* () {
    const row = yield* getMessageRow(db, id);
    if (canModify(actor, row.author) || actor.profile !== null) return yield* writableRow(db, actor, id, ifRevision);
    const access = yield* loadAccess(db, actor);
    if (!isBoardOwner(access) || !can(access, row.channel, "manage")) return yield* writableRow(db, actor, id, ifRevision);
    const live = yield* liveRow(db, actor, id, "read");
    yield* requireRevision(live, ifRevision);
    return live;
  });

type ChangedRow = Pick<MessageRow, "id" | "channel" | "re" | "revision">;

/** Record an edit already written to `row`. Editing a task's root holds the task; a scorable message's new revision is scored. */
export const recordEdited = (db: Db, row: ChangedRow, actor: Actor, now: number) =>
  Effect.gen(function* () {
    yield* queueRisk(db, row.id, now);
    const event = { type: "message.edited", actor, channel: row.channel, messageId: row.id, threadId: row.re ?? row.id };
    yield* appendEvent(db, { ...event, payload: { revision: row.revision + 1 } }, now);
    if (row.re === null) yield* onRootEdited(db, row.id, actor, now);
  });

/**
 * Tombstone a message: clear its text, blocks, labels, reactions and mentions.
 * Attachments stay stored. Deleting a task's root cancels the task.
 */
export const tombstone = (db: Db, row: ChangedRow, actor: Actor, now: number) =>
  Effect.gen(function* () {
    yield* db.run(
      "UPDATE messages SET text = '', blocks = '[]', revision = revision + 1, deleted_at = ?, deleted_by = ? WHERE id = ?",
      now,
      actor.id,
      row.id,
    );
    for (const table of ["labels", "reactions", "mentions"]) yield* db.run(`DELETE FROM ${table} WHERE message_id = ?`, row.id);
    yield* dropRisk(db, row.id);
    const event = { type: "message.deleted", actor, channel: row.channel, messageId: row.id, threadId: row.re ?? row.id };
    yield* appendEvent(db, { ...event, payload: { revision: row.revision + 1 } }, now);
    if (row.re === null) yield* onRootDeleted(db, row.id, actor, now);
  });
