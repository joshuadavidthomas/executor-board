import { boolean, mutation, number, object, query, router, string, type MutationContext, type SqlReader } from "apps";
import type { requirements } from "./requirements.js";
import { loadAccess, readsEverything, requireAccess } from "./access.js";
import { getMessageRow } from "./board.js";
import { account, As, transactAs, type M, type Q } from "./common.js";
import { Download, Upload } from "./schema.js";
import { BoardError } from "./errors.js";
import { describeActor, type Actor } from "./identity.js";

/** Largest part an upload call takes, as base64 characters (about 750 KB of data). */
export const MAX_PART_BASE64 = 1_000_000;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function decodedLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

type FileRow = {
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
type FileState = "uploading" | "complete" | "attached";

function fileState(row: Pick<FileRow, "complete" | "message_id">): FileState {
  if (row.message_id) return "attached";
  return row.complete === 1 ? "complete" : "uploading";
}

function getFile(sql: SqlReader, id: string): FileRow {
  const row = sql.exec<FileRow>("SELECT * FROM files WHERE id = ?", id).toArray()[0];
  if (!row) throw new BoardError("file_not_found", `No file ${id}.`);
  return row;
}

function uploadOut(row: FileRow) {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: row.size,
    parts: row.parts,
    complete: row.complete === 1,
  };
}

function cleanName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200);
  if (!name) throw new BoardError("invalid_file", "A file needs a name.");
  return name;
}

/**
 * Attach uploaded files to a new message. Runs inside the posting
 * transaction; each file must be complete, the poster's own, and unattached.
 */
export function attachFiles(sql: SqlReader, actor: Actor, messageId: string, ids: readonly string[]) {
  if (ids.length > MAX_FILES_PER_MESSAGE) {
    throw new BoardError("too_many_files", `A message holds at most ${MAX_FILES_PER_MESSAGE} files.`);
  }
  for (const id of new Set(ids)) {
    const row = getFile(sql, id);
    if (row.uploader !== actor.principal) throw new BoardError("file_not_yours", `${id} was uploaded by someone else.`);
    const state = fileState(row);
    if (state === "uploading") throw new BoardError("file_incomplete", `${id} is still uploading; send its last part with \`done: true\`.`);
    if (state === "attached") throw new BoardError("file_attached", `${id} is already attached to ${row.message_id}.`);
    sql.exec("UPDATE files SET message_id = ? WHERE id = ?", messageId, id);
  }
}

export const upload = mutation(
  {
    description:
      "Upload a file to attach to a post or reply (up to 10 MB). Send its bytes as base64 in parts of up to 1,000,000 characters: the first call starts the file and returns its `id`; pass that as `file` with each next part, and `done: true` on the last (the default for a one-part file). Then pass the id in `files` on `post` or `reply`. Unattached uploads are removed after a day.",
    input: object({
      name: string({ description: "File name, such as `screenshot.png`" }).optional(),
      contentType: string({ description: "MIME type, such as `image/png`; default `application/octet-stream`" }).optional(),
      base64: string({ description: "This part's bytes, base64-encoded" }),
      file: string({ description: "The id from the first part, to add the next part" }).optional(),
      done: boolean({ description: "`false` while more parts follow; default `true`" }).optional(),
      as: As,
    }),
    output: Upload,
  },
  async (ctx: M, input) =>
    transactAs(ctx, input.as, (sql, actor) => {
      const data = input.base64.replace(/\s+/g, "");
      if (data.length > MAX_PART_BASE64) {
        throw new BoardError("part_too_large", `Send at most ${MAX_PART_BASE64} base64 characters per part.`);
      }
      if (data.length % 4 !== 0 || !BASE64.test(data)) throw new BoardError("invalid_base64", "The part isn't valid base64.");
      const bytes = decodedLength(data);
      let row: FileRow;
      if (input.file) {
        row = getFile(sql, input.file);
        if (row.uploader !== actor.principal) throw new BoardError("file_not_yours", `${row.id} was uploaded by someone else.`);
        if (fileState(row) !== "uploading") throw new BoardError("file_complete", `${row.id} is complete; start a new upload.`);
      } else {
        if (!input.name) throw new BoardError("invalid_file", "Give the file a `name` on its first part.");
        const contentType = (input.contentType ?? "application/octet-stream").trim().toLowerCase().slice(0, 100);
        if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(contentType)) {
          throw new BoardError("invalid_file", `Not a MIME type: "${input.contentType}".`);
        }
        row = sql
          .exec<FileRow>(
            "INSERT INTO files (id, uploader, name, content_type, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
            `file_${crypto.randomUUID()}`,
            actor.principal,
            cleanName(input.name),
            contentType,
            Date.now(),
          )
          .one();
      }
      if (row.size + bytes > MAX_FILE_BYTES) {
        throw new BoardError("file_too_large", `Files are limited to ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      }
      if (bytes > 0) {
        sql.exec("INSERT INTO file_parts (file_id, n, data) VALUES (?, CAST(? AS INTEGER), ?)", row.id, row.parts, data);
      }
      const done = input.done ?? true;
      if (done && row.size + bytes === 0) throw new BoardError("empty_file", "The file has no bytes.");
      return uploadOut(
        sql
          .exec<FileRow>(
            "UPDATE files SET size = size + CAST(? AS INTEGER), parts = parts + CAST(? AS INTEGER), complete = ? WHERE id = ? RETURNING *",
            bytes,
            bytes > 0 ? 1 : 0,
            done ? 1 : 0,
            row.id,
          )
          .one(),
      );
    }),
);

export const download = query(
  {
    description:
      "Download an attached file (or your own upload) one part at a time, as base64. Message `files` lists each file's id; ask for `part` 0 to `parts - 1`. A deleted message's files stay downloadable by their uploader and by those who can read every channel.",
    input: object({ id: string(), part: number({ description: "Default 0" }).optional(), as: As }),
    output: Download,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const actor = describeActor(account(ctx), input.as);
    const row = getFile(sql, input.id);
    if (fileState(row) === "attached") {
      const message = getMessageRow(sql, row.message_id!);
      if (message.deleted_at !== null) {
        // A deleted message's files stay for their uploader and for those who read every channel.
        if (row.uploader !== actor.principal && !readsEverything(loadAccess(sql, actor))) {
          throw new BoardError("file_not_found", `No file ${input.id}.`);
        }
      } else {
        requireAccess(sql, actor, message.channel, "read");
      }
    } else if (row.uploader !== actor.principal) {
      throw new BoardError("file_not_found", `No file ${input.id}.`);
    }
    const part = Math.trunc(input.part ?? 0);
    const data = sql
      .exec<{ data: string }>("SELECT data FROM file_parts WHERE file_id = ? AND n = CAST(? AS INTEGER)", row.id, part)
      .toArray()[0];
    if (!data) throw new BoardError("part_not_found", `${row.id} has parts 0 to ${row.parts - 1}.`);
    return {
      id: row.id,
      name: row.name,
      contentType: row.content_type,
      size: row.size,
      parts: row.parts,
      part,
      base64: data.data,
      ...(row.message_id ? { messageId: row.message_id } : {}),
    };
  },
);

/** Remove uploads nobody attached within a day. Runs on a schedule. */
export const sweepFiles = mutation(
  {
    description: "Remove uploads nobody attached within a day now. The board also does this every hour.",
    input: object({}),
    output: object({ removed: number() }),
  },
  async (ctx: MutationContext<typeof requirements, "app">) =>
  ctx.sql.transaction((sql) => {
    const cutoff = Date.now() - PENDING_TTL_MS;
    sql.exec(
      "DELETE FROM file_parts WHERE file_id IN (SELECT id FROM files WHERE message_id IS NULL AND created_at < ?)",
      cutoff,
    );
    const removed = sql.exec("DELETE FROM files WHERE message_id IS NULL AND created_at < ?", cutoff).rowsWritten;
    return { removed };
  }),
);

export const fileTools = router(
  { upload, download, sweep: sweepFiles },
  { title: "Files", description: "Upload files to attach to messages, and download attachments." },
);
