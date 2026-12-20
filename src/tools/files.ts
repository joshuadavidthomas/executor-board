/**
 * `files.upload` and `files.download`. Bytes are in the app's file system,
 * metadata in SQL: an upload stores its part first, then records it in one
 * transaction (removing the part if that fails); a download checks access in
 * one read, then reads the part with no transaction open.
 */
import { Effect, FileSystem, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs, transactAs } from "../acting.ts";
import { loadAccess, readsEverything, requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { fileState, getFile, MAX_FILE_BYTES, type FileRow } from "../files.ts";
import { decodePart, readPart, removeParts, writePart } from "../files-io.ts";
import { getMessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { described } from "../shapes.ts";
import { Download as DownloadShape, Upload as UploadShape } from "../shapes/files.ts";
import { WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;

export const Upload = Tool.make("files.upload", {
  description:
    "Upload a file to attach to a post or reply (up to 10 MB). Send its bytes as base64 in parts of up to 1,000,000 characters: the first call starts the file and returns its `id`; pass that as `file` with each next part, and `done: true` on the last (the default for a one-part file). Then pass the id in `files` on `post` or `reply`. Unattached uploads are removed after a day.",
  parameters: Schema.Struct({
    name: opt(described(Schema.String, "File name, such as `screenshot.png`")),
    contentType: opt(described(Schema.String, "MIME type, such as `image/png`; default `application/octet-stream`")),
    base64: described(Schema.String, "This part's bytes, base64-encoded"),
    file: opt(described(Schema.String, "The id from the first part, to add the next part")),
    done: opt(described(Schema.Boolean, "`false` while more parts follow; default `true`")),
    ...WriteAsFields,
  }),
  success: UploadShape,
  failure: BoardFailure,
});

export const Download = Tool.make("files.download", {
  description:
    "Download an attached file (or your own upload) one part at a time, as base64. Message `files` lists each file's id; ask for `part` 0 to `parts - 1`. A deleted message's files stay downloadable by their uploader and by those who can read every channel.",
  parameters: Schema.Struct({ id: Schema.String, part: opt(described(Schema.Finite, "Default 0")), as: ReadAsField }),
  success: DownloadShape,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

const uploadOut = (row: FileRow) => ({
  id: row.id,
  name: row.name,
  contentType: row.content_type,
  size: row.size,
  parts: row.parts,
  complete: row.complete === 1,
});

const cleanName = (raw: string) =>
  pure(() => {
    // eslint-disable-next-line no-control-regex
    const name = raw.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200);
    if (!name) throw boardError("invalid_file", "A file needs a name.");
    return name;
  });

type UploadInput = Tool.Parameters<typeof Upload>;

/** The upload a part goes to: the caller's unfinished one, or a new one with id `newId`. */
const uploadRow = (db: Db, actor: Actor, input: UploadInput, newId: string, now: number) =>
  Effect.gen(function* () {
    if (input.file) {
      const row = yield* getFile(db, input.file);
      if (row.uploader !== actor.principal) return yield* boardError("file_not_yours", `${row.id} was uploaded by someone else.`);
      if (fileState(row) !== "uploading") return yield* boardError("file_complete", `${row.id} is complete; start a new upload.`);
      return row;
    }
    if (!input.name) return yield* boardError("invalid_file", "Give the file a `name` on its first part.");
    const contentType = (input.contentType ?? "application/octet-stream").trim().toLowerCase().slice(0, 100);
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(contentType)) return yield* boardError("invalid_file", `Not a MIME type: "${input.contentType}".`);
    return yield* db.one<FileRow>(
      "INSERT INTO files (id, uploader, name, content_type, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
      newId,
      actor.principal,
      yield* cleanName(input.name),
      contentType,
      now,
    );
  });

/** Record a part already stored at `path` (none for an empty last part). */
const recordPart = (db: Db, input: UploadInput, fileId: string, bytes: number, path: string | null) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const row = yield* uploadRow(db, actor, input, fileId, now);
      if (row.size + bytes > MAX_FILE_BYTES) return yield* boardError("file_too_large", `Files are limited to ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      if (path) yield* db.run("INSERT INTO file_parts (file_id, n, path, size) VALUES (?, CAST(? AS INTEGER), ?, ?)", row.id, row.parts, path, bytes);
      const done = input.done ?? true;
      if (done && row.size + bytes === 0) return yield* boardError("empty_file", "The file has no bytes.");
      return uploadOut(
        yield* db.one<FileRow>(
          "UPDATE files SET size = size + CAST(? AS INTEGER), parts = parts + CAST(? AS INTEGER), complete = ? WHERE id = ? RETURNING *",
          bytes,
          path ? 1 : 0,
          done ? 1 : 0,
          row.id,
        ),
      );
    }),
  );

export const upload = (db: Db, fs: FileSystem.FileSystem, input: UploadInput) =>
  Effect.gen(function* () {
    const bytes = yield* decodePart(input.base64);
    const fileId = input.file ?? `file_${crypto.randomUUID()}`;
    const path = bytes.length > 0 ? yield* writePart(fs, fileId, bytes) : null;
    return yield* recordPart(db, input, fileId, bytes.length, path).pipe(
      Effect.tapError(() => (path ? removeParts(fs, [path]) : Effect.void)),
      Effect.tapDefect(() => (path ? removeParts(fs, [path]) : Effect.void)),
    );
  });

type DownloadInput = Tool.Parameters<typeof Download>;

/** Who may read a file: an attached one's readers, or its uploader. A deleted message's files stay for their uploader and for those who read every channel. */
const requireReadable = (db: Db, actor: Actor, row: FileRow) =>
  Effect.gen(function* () {
    if (fileState(row) !== "attached") {
      if (row.uploader !== actor.principal) return yield* boardError("file_not_found", `No file ${row.id}.`);
      return;
    }
    const message = yield* getMessageRow(db, row.message_id!);
    if (message.deleted_at === null) return yield* Effect.asVoid(requireAccess(db, actor, message.channel, "read"));
    if (row.uploader !== actor.principal && !readsEverything(yield* loadAccess(db, actor))) {
      return yield* boardError("file_not_found", `No file ${row.id}.`);
    }
  });

export const download = (db: Db, fs: FileSystem.FileSystem, input: DownloadInput) =>
  Effect.gen(function* () {
    const part = Math.trunc(input.part ?? 0);
    const found = yield* readAs(db, input, (actor) =>
      Effect.gen(function* () {
        const row = yield* getFile(db, input.id);
        yield* requireReadable(db, actor, row);
        const stored = yield* db.first<{ path: string }>("SELECT path FROM file_parts WHERE file_id = ? AND n = CAST(? AS INTEGER)", row.id, part);
        if (!stored) return yield* boardError("part_not_found", `${row.id} has parts 0 to ${row.parts - 1}.`);
        return { row, path: stored.path };
      }),
    );
    const { row } = found;
    return {
      id: row.id,
      name: row.name,
      contentType: row.content_type,
      size: row.size,
      parts: row.parts,
      part,
      base64: yield* readPart(fs, found.path),
      ...(row.message_id ? { messageId: row.message_id } : {}),
    };
  });
