/**
 * What the board keeps, and for how long. The jobs in jobs.ts run these on a
 * schedule (hourly prune and upload sweep, a lease sweep each minute). Each
 * runs in one transaction it opens itself.
 */
import { Clock, Effect, FileSystem } from "effect";
import type { Db } from "./db.ts";
import { partPathsOf } from "./files.ts";
import { removeParts } from "./files-io.ts";
import { expireLeases } from "./tasks/rows.ts";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_UPLOAD_MS = 24 * 60 * 60 * 1000;

/** Task changes and inbox changes are kept for 30 days. Threads and task state stay. */
export const prune = (db: Db) =>
  Effect.gen(function* () {
    const cutoff = (yield* Clock.currentTimeMillis) - RETENTION_MS;
    return yield* db.transaction(
      Effect.gen(function* () {
        const events = yield* db.changed("DELETE FROM events WHERE type LIKE 'task.%' AND created_at < ?", cutoff);
        // Keep each actor's newest change, so a cursor taken from it still means "now".
        const pruned = `created_at < ? AND seq NOT IN (SELECT MAX(seq) FROM inbox_changes GROUP BY actor)`;
        // Remember how far each inbox was pruned, so older cursors fail with cursor_expired.
        yield* db.run(
          `INSERT INTO inbox_floors (actor, seq)
           SELECT actor, MAX(seq) FROM inbox_changes WHERE ${pruned} GROUP BY actor
           ON CONFLICT (actor) DO UPDATE SET seq = MAX(inbox_floors.seq, excluded.seq)`,
          cutoff,
        );
        const inboxChanges = yield* db.changed(`DELETE FROM inbox_changes WHERE ${pruned}`, cutoff);
        return { events, inboxChanges };
      }),
    );
  });

/** Record lapsed leases, so followers see `task.expired`. */
export const sweepLeases = (db: Db) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.map(db.transaction(expireLeases(db, now)), (expired) => ({ expired })));

/** Remove uploads nobody attached within a day: their rows, then their bytes. */
export const sweepUploads = (db: Db, fs: FileSystem.FileSystem) =>
  Effect.gen(function* () {
    const cutoff = String((yield* Clock.currentTimeMillis) - PENDING_UPLOAD_MS);
    const { removed, parts } = yield* db.transaction(
      Effect.gen(function* () {
        const stale =
          "message_id IS NULL AND created_at < CAST(? AS INTEGER) AND id NOT IN (SELECT j.value FROM schedules s, json_each(s.files) j WHERE s.status = 'pending')";
        const parts = yield* partPathsOf(db, stale, cutoff);
        yield* db.run(`DELETE FROM file_parts WHERE file_id IN (SELECT id FROM files WHERE ${stale})`, cutoff);
        return { removed: yield* db.changed(`DELETE FROM files WHERE ${stale}`, cutoff), parts };
      }),
    );
    yield* removeParts(fs, parts);
    return { removed };
  });
