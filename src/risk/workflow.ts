/**
 * Scoring in the background: one `ScoreRisk` workflow per queued revision,
 * started after the write that queued it (`scoreQueued`), so a write never
 * waits on Clef.
 *
 * Each attempt is an activity that runs `scoreRevision`: one short
 * transaction to read, Clef with none open, another to record. A failed
 * attempt leaves the row pending with a backoff (score.ts), and the workflow
 * sleeps on the durable clock for that long, then tries again, up to
 * MAX_RISK_ATTEMPTS. An attempt is safe to repeat: it scores only a row
 * that's still pending at the message's current revision.
 *
 * A run is named by the revision and when its scoring started, so
 * `risk.rescore` starts a fresh run for a revision scored before.
 */
import { Duration, Effect, Layer, Schema } from "effect";
import { HttpClient } from "effect/http";
import { Activity, DurableClock, Workflow, WorkflowEngine } from "effect/workflow";
import { Db } from "../db.ts";
import { classifierAccount, classifierLinked } from "./account.ts";
import { clefClassify } from "./clef.ts";
import { MAX_RISK_ATTEMPTS, retryDelayMs } from "./score.ts";
import { RiskScoring, scoreRevision, type Classify, type Scorer } from "./scoring.ts";

export const ScoreRisk = Workflow.make("ScoreRisk", {
  payload: { id: Schema.String, revision: Schema.Finite, startedAt: Schema.Finite },
  success: Schema.String,
  idempotencyKey: ({ id, revision, startedAt }) => `${id}:${revision}:${startedAt}`,
});

/**
 * The classifier as it stands now: Clef through the linked account,
 * undefined with none linked, or, when Executor can't say, one that fails
 * with why, so the attempt is recorded and retried.
 */
export const currentClassifier: Effect.Effect<Classify | undefined, never, HttpClient.HttpClient> = classifierAccount.pipe(
  Effect.map((account) => (account ? clefClassify(account) : undefined)),
  Effect.catch((error) => Effect.succeed<Classify>(() => Effect.fail(`Executor couldn't hand over the classifier account: ${error.message}`))),
);

/** Score with whatever classifier is linked now; returns the row's status afterwards. */
export const scoreNow = (db: Db, id: string, revision: number) =>
  Effect.flatMap(currentClassifier, (classify) => scoreRevision(db, classify, id, revision));

type Running = WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | HttpClient.HttpClient;

const attempt = (db: Db, id: string, revision: number, n: number): Effect.Effect<string, never, Running> =>
  Activity.make({ name: "score", success: Schema.String, execute: scoreNow(db, id, revision) }).pipe(
    Effect.provideService(Activity.CurrentAttempt, n),
    Effect.flatMap((status) =>
      status === "pending" && n < MAX_RISK_ATTEMPTS
        ? DurableClock.sleep({ name: `pause-${n}`, duration: Duration.millis(retryDelayMs(n)) }).pipe(
            Effect.andThen(attempt(db, id, revision, n + 1)),
          )
        : Effect.succeed(status),
    ),
  );

export const ScoreRiskLive = ScoreRisk.toLayer(({ id, revision }) => Effect.flatMap(Db, (db) => attempt(db, id, revision, 1)));

/** The app's scorer: asks Executor whether a classifier is linked, and starts a workflow per revision. */
export const RiskScoringLive = Layer.effect(RiskScoring)(
  Effect.gen(function* () {
    const services = yield* Effect.context<WorkflowEngine.WorkflowEngine | HttpClient.HttpClient>();
    const startOne = (row: { id: string; revision: number; startedAt: number }) =>
      ScoreRisk.execute(row, { discard: true }).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning(`Couldn't start risk scoring for ${row.id}; the sweep will take it`, cause)),
      );
    const scorer: Scorer = {
      linked: Effect.provide(classifierLinked, services),
      start: (_db, rows) => Effect.provide(Effect.forEach(rows, startOne, { discard: true }), services),
    };
    return scorer;
  }),
);
