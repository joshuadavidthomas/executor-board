/**
 * The board's scheduled jobs. Each one's work is a short transaction or a
 * few (retention.ts, risk/sweep.ts), so a slot's run is small; a run that
 * fails is delivered again until its slot is a day old.
 *
 *   lease-sweep   every minute   record lapsed claim leases (`task.expired`)
 *   prune         hourly, :00    drop task and inbox changes past 30 days
 *   upload-sweep  hourly, :30    remove uploads nobody attached within a day
 *   risk-sweep    every minute   score revisions no workflow finished; only
 *                                with the RISK_SWEEP setting on
 *   github-sweep  hourly, :15    reread Vouch lists, retry repository webhooks
 *                                and restart replies no workflow sent
 *   nightly-copy  daily, 03:00   copy the board to its R2 bucket, when one is
 *                                linked (backup/r2.ts)
 *
 * The risk sweep is off by default, as legacy's schedule started paused.
 * Off, it isn't mounted at all, so it costs the app no wakes (Executor Cloud
 * allows 600 an hour); a workflow already retries its own failures, and
 * `risk.rescore` scores a revision again by hand. Changing the setting
 * restarts the app, which mounts or drops the job.
 */
import { Settings } from "apps";
import { Cron, Effect, FileSystem, Layer } from "effect";
import { ClusterCron } from "effect/cluster";
import { backupAccount, copyBoard } from "./backup/r2.ts";
import { Db } from "./db.ts";
import { prune, sweepLeases, sweepUploads } from "./retention.ts";
import { RiskScoring } from "./risk/scoring.ts";
import { sweepRisk } from "./risk/sweep.ts";
import { currentClassifier } from "./risk/workflow.ts";
import { deliverDueSchedules } from "./schedules.ts";
import { sweepGitHub } from "./sync/sweep.ts";
import { GitHubSync } from "./sync/workflow.ts";

export const settings = Settings.declare({
  RISK_SWEEP: Settings.text("Risk sweep", {
    default: "off",
    description:
      "`on` runs a job every minute that scores what risk scoring left unfinished, such as a revision whose workflow never started. `off` (the default) doesn't run it; `risk.rescore` scores a message again by hand.",
  }),
});

const every = (cron: string) => Cron.parseUnsafe(cron, "UTC");

export const LeaseSweep = ClusterCron.make({
  name: "lease-sweep",
  cron: every("0 * * * * *"),
  execute: Effect.gen(function* () {
    const db = yield* Db;
    yield* sweepLeases(db);
    yield* deliverDueSchedules(db, yield* RiskScoring, yield* GitHubSync);
  }),
});

export const Prune = ClusterCron.make({
  name: "prune",
  cron: every("0 0 * * * *"),
  execute: Effect.asVoid(Effect.flatMap(Db, prune)),
});

export const UploadSweep = ClusterCron.make({
  name: "upload-sweep",
  cron: every("0 30 * * * *"),
  execute: Effect.gen(function* () {
    yield* sweepUploads(yield* Db, yield* FileSystem.FileSystem);
  }),
});

export const RiskSweep = ClusterCron.make({
  name: "risk-sweep",
  cron: every("30 * * * * *"),
  // One run at a time, so two never score the same row; slots missed while idle aren't caught up.
  calculateNextRunFromPrevious: true,
  skipIfOlderThan: "5 minutes",
  execute: Effect.gen(function* () {
    yield* sweepRisk(yield* Db, yield* currentClassifier);
  }),
});

export const GitHubSweep = ClusterCron.make({
  name: "github-sweep",
  cron: every("0 15 * * * *"),
  execute: Effect.gen(function* () {
    yield* sweepGitHub(yield* Db, yield* GitHubSync);
  }),
});

export const NightlyCopy = ClusterCron.make({
  name: "nightly-copy",
  cron: every("0 0 3 * * *"),
  // One copy a night: a slot missed while idle isn't made up later in the day.
  skipIfOlderThan: "6 hours",
  execute: Effect.gen(function* () {
    const account = yield* Effect.orElseSucceed(backupAccount, () => undefined);
    if (account) yield* copyBoard(yield* Db, yield* FileSystem.FileSystem, account, "nightly");
  }),
});

/** Whether a RISK_SWEEP value turns the sweep on. */
export const sweepOn = (value: string) => value.trim().toLowerCase() === "on";

export const Jobs = Layer.mergeAll(
  LeaseSweep,
  Prune,
  UploadSweep,
  GitHubSweep,
  NightlyCopy,
  Layer.unwrap(Effect.map(Effect.orDie(settings.RISK_SWEEP), (value) => (sweepOn(value) ? RiskSweep : Layer.empty))),
);
