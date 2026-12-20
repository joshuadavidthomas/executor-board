/**
 * The seam between the board and its risk classifier.
 *
 * A write queues revisions in its transaction (queue.ts). After it commits,
 * `scoreQueued` hands them to the `RiskScoring` service. The app's service
 * (workflow.ts) starts one `ScoreRisk` workflow per revision, which runs
 * `scoreRevision` with Clef as `classify`; a scheduled sweep (jobs.ts) picks
 * up what no workflow finished. With no classifier linked, shadow scopes drop
 * the rows and enforced scopes record them `skipped`, as legacy did with no
 * Cloudflare account linked. Phase 2's tests provide a service that records
 * what it was handed and scores it with a fake `classify` when they choose.
 *
 * Nothing here asks the classifier inside a transaction: it reads in one,
 * asks with none open, and records in another.
 */
import { Clock, Context, Effect } from "effect";
import type { Db } from "../db.ts";
import type { Classification, RiskState } from "./classifier.ts";
import { claimFresh, dueRow, recordOutcome, riskState, type Outcome } from "./score.ts";

/** A revision a write queued, and when its scoring started (which names its workflow run). */
export type Queued = { readonly id: string; readonly revision: number; readonly startedAt: number };

export interface Scorer {
  /** Whether a classifier is linked. Without one, a write's queued rows are settled as unlinked right after it. */
  readonly linked: Effect.Effect<boolean>;
  /** Start scoring revisions a write queued, after its transaction. */
  readonly start: (db: Db, rows: ReadonlyArray<Queued>) => Effect.Effect<void>;
}

/** No classifier at all: what a board gets without the app's service (workflow.ts). */
export const NO_CLASSIFIER: Scorer = { linked: Effect.succeed(false), start: () => Effect.void };

export const RiskScoring = Context.Reference<Scorer>("board/RiskScoring", { defaultValue: () => NO_CLASSIFIER });

/** Ask the classifier about one state; fails with the error's text. */
export type Classify = (state: RiskState) => Effect.Effect<Classification, string>;

/**
 * Score one queued revision: read it, ask `classify` with no transaction
 * open, then record the outcome in one transaction. A row that isn't pending,
 * or a revision that's no longer the message's, is left alone or skipped
 * without asking. With no `classify` (no account), the row is recorded
 * unlinked. Returns the row's status afterwards.
 */
export const scoreRevision = (db: Db, classify: Classify | undefined, id: string, revision: number): Effect.Effect<string> =>
  Effect.gen(function* () {
    const read = yield* db.transaction(
      Effect.gen(function* () {
        const due = yield* dueRow(db, id, revision);
        if (!due || due.status !== "pending") return { done: due?.status ?? "missing" } as const;
        const current = yield* db.first<{ revision: number }>("SELECT revision FROM messages WHERE id = ?", id);
        return { state: current?.revision === revision ? yield* riskState(db, id) : undefined } as const;
      }),
    );
    if ("done" in read) return read.done;
    const outcome: Outcome = !read.state
      ? { kind: "error", error: "superseded or deleted" } // recordOutcome skips it
      : !classify
        ? { kind: "unlinked" }
        : yield* classify(read.state).pipe(
            Effect.map((classification): Outcome => ({ kind: "scored", classification })),
            Effect.catch((error) => Effect.succeed<Outcome>({ kind: "error", error })),
          );
    const now = yield* Clock.currentTimeMillis;
    // A low score that releases a held wake announces it in this transaction (score.ts).
    yield* db.transaction(recordOutcome(db, id, revision, outcome, now));
    return (yield* dueRow(db, id, revision))?.status ?? "unscored";
  });

/**
 * After a write's transaction: hand the revisions it queued to the scorer
 * (`RiskScoring`, read when the tools are built). Never part of the write's
 * transaction, and whether a classifier is linked is asked between the two,
 * since it's a call to Executor. A start that fails leaves the row to the
 * sweep (jobs.ts).
 */
export const scoreQueued = (db: Db, scorer: Scorer) =>
  Effect.gen(function* () {
    if (!(yield* db.first("SELECT 1 FROM message_risk WHERE status = 'pending' AND started_at IS NULL LIMIT 1"))) return;
    const linked = yield* scorer.linked;
    const now = yield* Clock.currentTimeMillis;
    const { start } = yield* db.transaction(claimFresh(db, linked, now));
    if (start.length) yield* scorer.start(db, start);
  });
