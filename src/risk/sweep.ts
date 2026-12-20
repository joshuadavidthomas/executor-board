/**
 * The risk sweep: score revisions no workflow finished. A workflow retries its
 * own failures (workflow.ts), so this only finds rows whose workflow never
 * started or stopped early, and only once they're WORKFLOW_GRACE_MS past due,
 * so it doesn't race a workflow that's about to wake. Each row is scored as a
 * workflow attempt is: read, ask with no transaction open, record.
 */
import { Clock, Effect } from "effect";
import type { Db } from "../db.ts";
import { WORKFLOW_GRACE_MS } from "./queue.ts";
import { dueRows } from "./score.ts";
import { scoreRevision, type Classify } from "./scoring.ts";

/** Rows taken per run; the next run takes the rest. */
const SWEEP_BATCH = 10;

export const sweepRisk = (db: Db, classify: Classify | undefined) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const due = yield* dueRows(db, now - WORKFLOW_GRACE_MS, SWEEP_BATCH);
    for (const row of due) yield* scoreRevision(db, classify, row.id, row.revision);
    return { tried: due.length };
  });
