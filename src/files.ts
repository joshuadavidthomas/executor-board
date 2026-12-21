/**
 * Attachments. A file's bytes are in the app's file system, one object per
 * part (`/files/<file id>/<part uuid>`); its metadata, its parts' places and
 * who may read it are in SQL (`files`, `file_parts`), so attaching and access
 * checks stay inside transactions. Bytes are written before the transaction
 * that records them and read after the one that checks access: a transaction
 * never waits on storage (see docs/apps2-port.md, "Files").
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import type { Actor } from "./identity.ts";

/** Largest part an upload call takes, as base64 characters (about 750 KB of data). */
export const MAX_PART_BASE64 = 1_000_000;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;

export type FileRow = {
  id: string;
  uploader: string;
  name: string;
  content_type: string;
  size: number;
  parts: number;
  complete: number;
  message_id: string | null;
  created_at: number;
};

/**
 * Where a file is: uploading (parts still coming), complete (every part in,
 * not attached), or attached to a message. Only a complete file attaches, so
 * an attached one is complete too. An attached file's message may be deleted
 * later; the file stays, for fewer readers (see `download`).
 */
export type FileState = "uploading" | "complete" | "attached";

export function fileState(row: Pick<FileRow, "complete" | "message_id">): FileState {
  if (row.message_id) return "attached";
  return row.complete === 1 ? "complete" : "uploading";
}

export const getFile = (db: Db, id: string): Effect.Effect<FileRow, BoardError> =>
  Effect.flatMap(db.first<FileRow>("SELECT * FROM files WHERE id = ?", id), (row) =>
    row ? Effect.succeed(row) : Effect.fail(boardError("file_not_found", `No file ${id}.`)),
  );

/** Where a part's bytes live in the app's file system. */
export const partPath = (fileId: string, part: string) => `/files/${fileId}/${part}`;

/**
 * Attach uploaded files to a new message. Runs inside the posting
 * transaction; each file must be complete, the poster's own, and unattached.
 */
export const attachFiles = (
  db: Db,
  actor: Actor,
  messageId: string,
  ids: readonly string[],
  ignoreScheduleId?: string,
): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    if (ids.length > MAX_FILES_PER_MESSAGE) {
      return yield* boardError("too_many_files", `A message holds at most ${MAX_FILES_PER_MESSAGE} files.`);
    }
    for (const id of new Set(ids)) {
      const row = yield* getFile(db, id);
      if (row.uploader !== actor.principal) return yield* boardError("file_not_yours", `${id} was uploaded by someone else.`);
      const state = fileState(row);
      if (state === "uploading") return yield* boardError("file_incomplete", `${id} is still uploading; send its last part with \`done: true\`.`);
      if (state === "attached") return yield* boardError("file_attached", `${id} is already attached to ${row.message_id}.`);
      const reserved = yield* db.first<{ id: string }>(
        "SELECT id FROM schedules WHERE status = 'pending' AND id != ? AND EXISTS (SELECT 1 FROM json_each(files) j WHERE j.value = ?) LIMIT 1",
        ignoreScheduleId ?? "",
        id,
      );
      if (reserved) return yield* boardError("file_attached", `${id} is already scheduled on ${reserved.id}.`);
      yield* db.run("UPDATE files SET message_id = ? WHERE id = ?", messageId, id);
    }
  });

/** Part paths of every file attached to messages matching `where` (bound to `params`), for removing after a commit. */
export const partPathsOf = (db: Db, where: string, ...params: string[]) =>
  Effect.map(
    db.all<{ path: string }>(`SELECT path FROM file_parts WHERE file_id IN (SELECT id FROM files WHERE ${where})`, ...params),
    (rows) => rows.map((r) => r.path),
  );
