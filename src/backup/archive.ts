/**
 * The board as one file, and back: every table the board keeps, row for
 * row, with the bytes of every attachment, as gzipped JSON. A manager of the
 * whole board downloads one from the page (`/api/export`) and restores one
 * into an empty board (`/api/import`); the nightly copy (r2.ts) sends the
 * same file to an R2 bucket.
 *
 *   { format: "board-archive", version: 1, schema: 8,
 *     exportedAt, exportedBy,
 *     tables: { actors: [{ id, principal, ... }], ... },
 *     files: [{ path, base64 }] }
 *
 * Rows are objects keyed by column, so an archive reads on its own and an
 * older one restores into a newer schema: a column it lacks takes its
 * default. `schema` is the last migration the board had run; a newer
 * archive than the board is refused.
 *
 * Two tables are this app's own wiring, not the board's data, so an archive
 * leaves them out and a restore leaves them as they are: `github_hooks` (the
 * address Executor made for this app's linked GitHub account) and
 * `backup_runs`. Executor's own tables (`apps_*`, `cluster_*`) aren't the
 * board's either.
 *
 * A restore puts back what was running, not where it ran: webhooks register
 * again for this app (GitHub's sweep adopts a hook that already points here),
 * risk scoring starts again for revisions still pending, and replies still
 * waiting for GitHub go with the next hourly sweep.
 */
import { Effect, FileSystem } from "effect";
import { Base64 } from "effect/encoding";
import { canManageScope, loadAccess } from "../access.ts";
import type { Caller } from "../caller.ts";
import type { Db, Param, Row } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";
import { ensureActor } from "../identity.ts";
import { scoreQueued, type Scorer } from "../risk/scoring.ts";

export const ARCHIVE_FORMAT = "board-archive";
export const ARCHIVE_VERSION = 1;

/** Every table of the board's data, in an archive and replaced by a restore. */
export const TABLES = [
  "actors",
  "channels",
  "messages",
  "labels",
  "reactions",
  "mentions",
  "events",
  "grants",
  "private_scopes",
  "tasks",
  "task_needs",
  "task_plans",
  "follows",
  "inbox_items",
  "inbox_changes",
  "inbox_floors",
  "files",
  "file_parts",
  "message_risk",
  "risk_policies",
  "task_approvals",
  "approval_policies",
  "sync_repos",
  "sync_copies",
  "sync_outbox",
  "vouch_lists",
  "vouch_entries",
  "schedules",
] as const;

/** This app's own tables: not in an archive, and untouched by a restore. */
export const INSTANCE_TABLES = ["github_hooks", "backup_runs"] as const;

/** Where an attachment part's bytes live in the app's file system (files.ts `partPath`). */
const PART_PATH = /^\/files\/file_[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

/** The most an upload may be, gzipped. */
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

export interface Archive {
  readonly format: typeof ARCHIVE_FORMAT;
  readonly version: typeof ARCHIVE_VERSION;
  readonly schema: number;
  readonly exportedAt: string;
  readonly exportedBy: string;
  readonly tables: Readonly<Record<string, ReadonlyArray<Row>>>;
  readonly files: ReadonlyArray<{ readonly path: string; readonly base64: string }>;
}

/** What a restore put back. */
export interface Restored {
  readonly exportedAt: string;
  readonly exportedBy: string;
  readonly rows: Readonly<Record<string, number>>;
  readonly files: number;
}

/** The last migration the board has run. */
const schemaOf = (db: Db) => Effect.map(db.one<{ n: number | null }>("SELECT max(migration_id) AS n FROM apps_migrations"), (r) => r.n ?? 0);

const bytesOf = (stream: ReadableStream<Uint8Array>) => Effect.promise(() => new Response(stream).arrayBuffer()).pipe(Effect.map((b) => new Uint8Array(b)));

const gzip = (bytes: Uint8Array) => bytesOf(new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip")));

/** The archive's JSON text, from gzipped or plain bytes. */
const unpack = (bytes: Uint8Array): Effect.Effect<string, BoardError> =>
  Effect.gen(function* () {
    const zipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const plain = zipped
      ? yield* Effect.tryPromise({
          try: () => new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer(),
          catch: () => boardError("invalid_archive", "That file is gzipped, but it doesn't unzip."),
        })
      : bytes;
    return new TextDecoder().decode(plain);
  });

/**
 * Read the whole board in one transaction, so the archive is one state of it,
 * then the attachments' bytes. A part whose bytes are gone (an upload the
 * sweep removed just then) is left out, with a warning.
 */
export const exportArchive = (db: Db, fs: FileSystem.FileSystem, exportedBy: string, now: number): Effect.Effect<Archive> =>
  Effect.gen(function* () {
    const { tables, schema } = yield* db.transaction(
      Effect.gen(function* () {
        const tables: Record<string, Row[]> = {};
        for (const table of TABLES) tables[table] = yield* db.all(`SELECT * FROM ${table} ORDER BY rowid`);
        return { tables, schema: yield* schemaOf(db) };
      }),
    );
    const files: { path: string; base64: string }[] = [];
    for (const part of (tables["file_parts"] ?? []) as unknown as ReadonlyArray<{ path: string }>) {
      const bytes = yield* Effect.option(fs.readFile(part.path));
      if (bytes._tag === "Some") files.push({ path: part.path, base64: Base64.encode(bytes.value) });
      else yield* Effect.logWarning(`An archive left out ${part.path}: its bytes are gone`);
    }
    return { format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, schema, exportedAt: new Date(now).toISOString(), exportedBy, tables, files };
  });

/** An archive as the file a person downloads or the bucket keeps: gzipped JSON. */
export const packArchive = (archive: Archive) => gzip(new TextEncoder().encode(JSON.stringify(archive)));

const invalid = (message: string) => boardError("invalid_archive", message);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Check an archive against this board before anything is written: its format, schema, tables, columns and files. */
const parse = (db: Db, text: string): Effect.Effect<Archive, BoardError> =>
  Effect.gen(function* () {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return yield* invalid("That file isn't a board archive: it isn't JSON.");
    }
    if (!isRecord(raw) || raw["format"] !== ARCHIVE_FORMAT) return yield* invalid("That file isn't a board archive.");
    if (raw["version"] !== ARCHIVE_VERSION) return yield* invalid(`This board reads archive version ${ARCHIVE_VERSION}, and that file is version ${String(raw["version"])}.`);
    const schema = raw["schema"];
    const current = yield* schemaOf(db);
    if (typeof schema !== "number" || !Number.isInteger(schema)) return yield* invalid("The archive doesn't say which schema it has.");
    if (schema > current) return yield* invalid(`The archive is from a newer board (schema ${schema}; this one is ${current}). Update this board first.`);
    const tables = raw["tables"];
    if (!isRecord(tables)) return yield* invalid("The archive has no tables.");
    for (const [table, rows] of Object.entries(tables)) {
      if (!(TABLES as ReadonlyArray<string>).includes(table)) return yield* invalid(`The archive has a table this board doesn't keep: ${table}.`);
      if (!Array.isArray(rows)) return yield* invalid(`The archive's ${table} isn't a list of rows.`);
      const columns = new Set((yield* db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)).map((c) => c.name));
      for (const row of rows) {
        if (!isRecord(row)) return yield* invalid(`A row of ${table} isn't an object.`);
        for (const [column, value] of Object.entries(row)) {
          if (!columns.has(column)) return yield* invalid(`${table} has no column ${column} on this board.`);
          if (value !== null && typeof value !== "string" && typeof value !== "number") return yield* invalid(`${table}.${column} holds something other than text, a number or null.`);
        }
      }
    }
    const files = raw["files"] ?? [];
    if (!Array.isArray(files)) return yield* invalid("The archive's files aren't a list.");
    const parts = new Set(((tables["file_parts"] ?? []) as ReadonlyArray<Record<string, unknown>>).map((p) => p["path"]));
    for (const file of files) {
      if (!isRecord(file) || typeof file["path"] !== "string" || typeof file["base64"] !== "string") return yield* invalid("A file in the archive has no path or bytes.");
      if (!PART_PATH.test(file["path"]) || !parts.has(file["path"])) return yield* invalid(`The archive has a file at a path no attachment uses: ${file["path"]}.`);
    }
    return { ...(raw as unknown as Archive), files: files as Archive["files"] };
  });

/**
 * Whether the board holds anything a restore would replace: a channel or a
 * message. Uploads nobody attached don't count; the sweep removes them in a
 * day anyway, and a restore removes them now.
 */
const holdsData = (db: Db) =>
  Effect.map(db.one<{ n: number }>("SELECT (SELECT count(*) FROM channels) + (SELECT count(*) FROM messages) AS n"), (r) => r.n > 0);

export const notEmpty = () =>
  boardError("board_not_empty", "A restore goes into an empty board, and this one has channels or messages. Restore into a new copy of the app instead.");

/** Refuse a restore unless the board is empty. */
export const requireEmpty = (db: Db) => Effect.flatMap(holdsData(db), (full) => (full ? Effect.fail(notEmpty()) : Effect.void));

/**
 * Put an archive's board into this one, which must be empty: the attachments'
 * bytes first, then every table in one transaction, replaced. The person
 * restoring keeps managing the board, whatever the archive's grants say.
 * Afterwards, scoring starts again for what was still pending.
 */
export const importArchive = (
  db: Db,
  fs: FileSystem.FileSystem,
  scorer: Scorer,
  caller: Caller,
  bytes: Uint8Array,
  now: number,
): Effect.Effect<Restored, BoardError> =>
  Effect.gen(function* () {
    const archive = yield* Effect.flatMap(unpack(bytes), (text) => parse(db, text));
    yield* requireEmpty(db);
    const written: string[] = [];
    for (const file of archive.files) {
      const decoded = Base64.decode(file.base64);
      if (decoded._tag === "Failure") return yield* invalid(`The bytes of ${file.path} aren't base64.`);
      yield* Effect.orDie(fs.makeDirectory(file.path.slice(0, file.path.lastIndexOf("/")), { recursive: true }));
      yield* Effect.orDie(fs.writeFile(file.path, decoded.success));
      written.push(file.path);
    }
    const { counts: rows, leftover } = yield* db
      .transaction(
        Effect.gen(function* () {
          yield* requireEmpty(db);
          // Uploads nobody attached go with the rest; their bytes are removed after the commit.
          const leftover = (yield* db.all<{ path: string }>("SELECT path FROM file_parts")).map((p) => p.path);
          const counts: Record<string, number> = {};
          for (const table of TABLES) yield* db.run(`DELETE FROM ${table}`);
          for (const table of TABLES) {
            const list = archive.tables[table] ?? [];
            for (const row of list) {
              const columns = Object.keys(row);
              yield* db.run(
                `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
                ...columns.map((c) => row[c] as Param),
              );
            }
            counts[table] = list.length;
          }
          // Running work belonged to the app that wrote the archive; this one starts its own.
          yield* db.run("UPDATE sync_repos SET hook_id = NULL, hook_account = NULL, hook_error = NULL");
          yield* db.run("UPDATE sync_outbox SET started_at = NULL WHERE status IN ('pending', 'sending')");
          yield* db.run("UPDATE message_risk SET started_at = NULL WHERE status = 'pending'");
          const actor = yield* ensureActor(db, caller, null, now);
          if (!canManageScope(yield* loadAccess(db, actor), "/")) {
            yield* db.run(
              "INSERT INTO grants (principal, scope, permission, granted_by, created_at) VALUES (?, '/', 'all', ?, ?)",
              actor.principal,
              actor.principal,
              now,
            );
          }
          return { counts, leftover };
        }),
      )
      .pipe(Effect.tapError(() => Effect.forEach(written, (path) => Effect.ignore(fs.remove(path)), { discard: true })));
    const kept = new Set(written);
    yield* Effect.forEach(leftover.filter((path) => !kept.has(path)), (path) => Effect.ignore(fs.remove(path)), { discard: true });
    yield* scoreQueued(db, scorer);
    return { exportedAt: archive.exportedAt, exportedBy: archive.exportedBy, rows, files: written.length };
  });
