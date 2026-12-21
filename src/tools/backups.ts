/**
 * `backups.status` and `backups.run`, both page-only and for whoever manages
 * the whole board: the nightly copy to R2 (backup/r2.ts), and whether this
 * board is empty enough to restore into. Downloading and restoring an
 * archive are routes, not tools (http/backup-routes.ts), since they move a
 * file rather than JSON.
 */
import { Effect, FileSystem, Redacted, Schema } from "effect";
import { Tool } from "effect/ai";
import { transactAsPage } from "../acting.ts";
import { canManageScope, loadAccess } from "../access.ts";
import { requireEmpty } from "../backup/archive.ts";
import { backupAccount, copyBoard, lastRuns } from "../backup/r2.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError } from "../errors.ts";
import { described } from "../shapes.ts";

const opt = Schema.optionalKey;

export const SCHEDULE = "Every night at 03:00 UTC";

const Run = Schema.Struct({
  trigger: Schema.Literals(["nightly", "manual"]),
  startedAt: Schema.Finite,
  finishedAt: Schema.NullOr(Schema.Finite),
  key: described(Schema.NullOr(Schema.String), "The object the copy went to; null when it failed"),
  bytes: Schema.NullOr(Schema.Finite),
  error: described(Schema.NullOr(Schema.String), "Why the copy failed; null when it landed"),
});

const BackupStatus = Schema.Struct({
  manages: described(Schema.Boolean, "Whether you manage the whole board; if not, nothing else here is filled in"),
  linked: described(Schema.Boolean, "Whether an R2 bucket is linked for the nightly copy"),
  bucket: opt(Schema.String),
  schedule: Schema.String,
  last: opt(described(Run, "The latest copy, landed or not")),
  landed: opt(described(Run, "The latest copy that landed")),
  canRestore: described(Schema.Boolean, "Whether the board is empty, so an archive can be restored into it"),
});

export const Status = Tool.make("backups.status", {
  description:
    "Show the board's nightly copy to R2: whether a bucket is linked, the latest copy and the latest that landed, and whether the board is empty enough to restore an archive into. For whoever manages `/`; anyone else gets `manages: false` and nothing more. Only on the board's page; agents get `page_only`.",
  success: BackupStatus,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const RunNow = Tool.make("backups.run", {
  description: "Copy the board to its R2 bucket now, as the nightly copy does, and return how it went. Takes `manage` on `/`. Only on the board's page; agents get `page_only`.",
  success: Run,
  failure: BoardFailure,
});

/** Fail unless the caller, on the page, manages the whole board. */
export const asBoardManager = (db: Db, action: string) =>
  transactAsPage(db, action, (actor) =>
    Effect.flatMap(loadAccess(db, actor), (access) =>
      canManageScope(access, "/") ? Effect.succeed(actor) : Effect.fail(boardError("forbidden", `Only someone who manages the whole board can ${action}.`)),
    ),
  );

/** The linked account, or undefined when there's none or Executor can't say. */
const linkedAccount = backupAccount.pipe(Effect.catch(() => Effect.succeed(undefined)));

export const status = (db: Db) =>
  Effect.gen(function* () {
    const manages = yield* asBoardManager(db, "see its backups").pipe(
      Effect.as(true),
      Effect.catchIf((error) => error.code === "forbidden", () => Effect.succeed(false)),
    );
    if (!manages) return { manages, linked: false, schedule: SCHEDULE, canRestore: false };
    const account = yield* linkedAccount;
    const bucket = account
      ? yield* account.credential.pipe(
          Effect.map(({ fields }) => (fields["bucket"] ? Redacted.value(fields["bucket"]) : undefined)),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const { last, landed } = yield* lastRuns(db);
    const canRestore = yield* Effect.match(requireEmpty(db), { onFailure: () => false, onSuccess: () => true });
    return { manages, linked: account !== undefined, ...(bucket ? { bucket } : {}), schedule: SCHEDULE, ...(last ? { last } : {}), ...(landed ? { landed } : {}), canRestore };
  });

export const run = (db: Db, fs: FileSystem.FileSystem) =>
  Effect.gen(function* () {
    yield* asBoardManager(db, "copy it to R2");
    const account = yield* linkedAccount;
    if (!account) {
      return yield* boardError("backup_not_linked", "No R2 bucket is linked yet: an admin links one to the app (its `backups` account) on the app's page in Executor.");
    }
    return yield* copyBoard(db, fs, account, "manual");
  });
