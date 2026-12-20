/**
 * The seam between the board and its risk classifier.
 *
 * A write queues revisions in its transaction (queue.ts). After it commits,
 * `scoreQueued` hands them to the `RiskScoring` service. Phase 2 has no
 * classifier, so the default service says none is linked: shadow scopes drop
 * the rows and enforced scopes record them `skipped`, as legacy did with no
 * Cloudflare account linked. Phase 4 provides a service that starts a
 * workflow per revision, whose step is `scoreRevision` with Clef as `classify`,
 * and a sweeper over `dueRows`. Tests provide one that records what it was
 * handed and scores it with a fake `classify` when they choose.
 *
 * Nothing here asks the classifier inside a transaction: it reads in one,
 * asks with none open, and records in another.
 */
import { Clock, Context, Effect } from "effect";
import type { Db } from "../db.ts";
import type { Classification, RiskState } from "./classifier.ts";
import { claimFresh, dueRow, recordOutcome, riskState, type Outcome } from "./score.ts";

export type Queued = { readonly id: string; readonly revision: number };

export interface Scorer {
  /** Whether a classifier is linked. Without one, a write's queued rows are settled as unlinked right after it. */
  readonly linked: boolean;
  /** Start scoring revisions a write queued, after its transaction. */
  readonly start: (db: Db, rows: ReadonlyArray<Queued>) => Effect.Effect<void>;
}

/** No classifier linked: phase 2's scorer. */
export const NO_CLASSIFIER: Scorer = { linked: false, start: () => Effect.void };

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
    // Released wakes are announced with `message.posted` in phase 6.
    yield* db.transaction(recordOutcome(db, id, revision, outcome, now));
    return (yield* dueRow(db, id, revision))?.status ?? "unscored";
  });

/**
 * After a write's transaction: hand the revisions it queued to the scorer
 * (`RiskScoring`, read when the tools are built). Never part of the write's
 * transaction; a start that fails leaves the row to the sweeper (phase 4).
 */
export const scoreQueued = (db: Db, scorer: Scorer) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { start } = yield* db.transaction(claimFresh(db, scorer.linked, now));
    if (start.length) yield* scorer.start(db, start);
  });
