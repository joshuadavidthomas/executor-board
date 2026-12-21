/**
 * Downloading and restoring the whole board, for a person on the board's
 * page who manages all of it (archive.ts has the format):
 *
 *   GET  /api/export   the archive, as `board-<date>.json.gz`
 *   POST /api/import   an archive as the body, restored into an empty board
 *
 * These are routes rather than tools: they move a file, not JSON, and agents
 * have no business with either, so they aren't on the MCP server at all. Who
 * may call them is decided as for page-only tools (acting.ts). A restore's
 * body must be `application/gzip`, `application/json` or
 * `application/octet-stream`: a form on another site can send none of those
 * without the browser asking this app first, so no other page can restore
 * into the board in your name.
 */
import { Clock, Effect, Exit, FileSystem } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { exportArchive, importArchive, MAX_ARCHIVE_BYTES, packArchive } from "../backup/archive.ts";
import { currentCaller } from "../caller.ts";
import { Db } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";
import { RiskScoring } from "../risk/scoring.ts";
import { asBoardManager } from "../tools/backups.ts";
import { statusOf } from "./status.ts";

export const EXPORT_PATH = "/api/export";
export const IMPORT_PATH = "/api/import";

const BODY_TYPES = new Set(["application/gzip", "application/x-gzip", "application/json", "application/octet-stream"]);

/** Answer a route's result, or its refusal as the tools route does; a defect is logged and answers `internal`. */
const answer = <R>(name: string, effect: Effect.Effect<HttpServerResponse.HttpServerResponse, BoardError, R>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    if (Exit.isSuccess(exit)) return exit.value;
    const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
    if (failed?._tag === "Fail") {
      const { code, message } = failed.error;
      return HttpServerResponse.jsonUnsafe({ _tag: "BoardError", code, message }, { status: statusOf(code) });
    }
    yield* Effect.logError(`${name} failed`, exit.cause);
    return HttpServerResponse.jsonUnsafe(
      { _tag: "BoardError", code: "internal", message: "The board hit an unexpected error. Try again; if it keeps happening, tell whoever runs the board." },
      { status: 500 },
    );
  });

export const BackupRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const fs = yield* FileSystem.FileSystem;
    const scorer = yield* RiskScoring;

    yield* router.add(
      "GET",
      EXPORT_PATH,
      answer(
        "Downloading the board",
        Effect.gen(function* () {
          const actor = yield* asBoardManager(db, "download the board");
          const now = yield* Clock.currentTimeMillis;
          const bytes = yield* packArchive(yield* exportArchive(db, fs, actor.id, now));
          const name = `board-${new Date(now).toISOString().slice(0, 10)}.json.gz`;
          return HttpServerResponse.uint8Array(bytes, {
            contentType: "application/gzip",
            headers: { "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
          });
        }),
      ),
    );

    yield* router.add(
      "POST",
      IMPORT_PATH,
      answer(
        "Restoring the board",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const type = (request.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
          if (!BODY_TYPES.has(type)) {
            return yield* boardError("invalid_archive", "Send the archive as the body, as application/gzip, application/json or application/octet-stream.");
          }
          const length = Number(request.headers["content-length"] ?? "0");
          if (length > MAX_ARCHIVE_BYTES) return yield* boardError("archive_too_large", `An archive can be at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB.`);
          yield* asBoardManager(db, "restore the board");
          const body = yield* Effect.mapError(request.arrayBuffer, () => boardError("invalid_archive", "The archive didn't arrive whole."));
          if (body.byteLength > MAX_ARCHIVE_BYTES) return yield* boardError("archive_too_large", `An archive can be at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB.`);
          const caller = yield* currentCaller;
          const now = yield* Clock.currentTimeMillis;
          const restored = yield* importArchive(db, fs, scorer, caller, new Uint8Array(body), now);
          return HttpServerResponse.jsonUnsafe(restored);
        }),
      ),
    );
  }),
);
