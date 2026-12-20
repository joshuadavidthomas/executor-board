/**
 * Moving attachment bytes between the app's file system and tools, outside
 * any transaction: a part is written before the transaction that records it,
 * and read after the one that checks access.
 */
import { Effect, FileSystem } from "effect";
import { Base64 } from "effect/encoding";
import { boardError, type BoardError } from "./errors.ts";
import { MAX_PART_BASE64, partPath } from "./files.ts";

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A part's bytes from its base64, checked before anything is stored. */
export const decodePart = (raw: string): Effect.Effect<Uint8Array, BoardError> =>
  Effect.gen(function* () {
    const data = raw.replace(/\s+/g, "");
    if (data.length > MAX_PART_BASE64) {
      return yield* boardError("part_too_large", `Send at most ${MAX_PART_BASE64} base64 characters per part.`);
    }
    const decoded = data.length % 4 === 0 && BASE64.test(data) ? Base64.decode(data) : undefined;
    if (!decoded || decoded._tag === "Failure") return yield* boardError("invalid_base64", "The part isn't valid base64.");
    return decoded.success;
  });

/** Store a part's bytes under a new path in the file's directory, and return the path. */
export const writePart = (fs: FileSystem.FileSystem, fileId: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const path = partPath(fileId, crypto.randomUUID());
    yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    yield* fs.writeFile(path, bytes);
    return path;
  }).pipe(Effect.orDie);

/** A stored part, as base64. A part recorded in SQL whose bytes are gone is a defect. */
export const readPart = (fs: FileSystem.FileSystem, path: string) =>
  Effect.map(Effect.orDie(fs.readFile(path)), (bytes) => Base64.encode(bytes));

/** Remove stored parts, best effort: one left behind is the sweep's (phase 4). */
export const removeParts = (fs: FileSystem.FileSystem, paths: readonly string[]) =>
  Effect.forEach(paths, (path) => Effect.ignore(fs.remove(path)), { discard: true });

