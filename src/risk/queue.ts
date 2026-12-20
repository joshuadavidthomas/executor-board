/**
 * Queueing revisions for risk scoring, inside the writing transaction: a
 * `pending` row per revision. After the transaction, the write hands what it
 * queued to the scorer (scoring.ts). The transaction can't see whether a
 * classifier is linked, so it queues; with none, the follow-up drops the row
 * in shadow scopes (the message stays unscored) and marks it `skipped` in
 * enforced ones, which stay closed until a classifier is linked or
 * enforcement is turned off.
 */
import { Effect } from "effect";
import { isPrivate, loadAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { isExternalActor } from "../hydrate.ts";
import { labelFor, policyFor, setRiskLabel, type RiskLabel, type RiskPolicy, type RiskStatus } from "./policy.ts";

/** How long the sweep (jobs.ts) leaves a row to the workflow scoring it: a new row is due this long after it is queued, and the sweep takes a row only this long past due. */
export const WORKFLOW_GRACE_MS = 120_000;

export type QueueRow = { id: string; channel: string; re: string | null; author: string; revision: number; deleted_at: number | null };

export const messageRow = (db: Db, id: string) =>
  db.first<QueueRow>("SELECT id, channel, re, author, revision, deleted_at FROM messages WHERE id = ?", id);

/**
 * Whether agents may act on this message, so it's scored: inbound GitHub
 * content, a task's root, or a reply in a task's thread. `task` says the
 * message is about to become a task's root. Private channels are scored only
 * where the policy says `scorePrivate`, since the text leaves the board.
 */
const scorable = (db: Db, row: QueueRow, policy: RiskPolicy, task: boolean) =>
  Effect.gen(function* () {
    if (row.deleted_at !== null) return false;
    if (isPrivate(yield* loadAccess(db, "board"), row.channel) && !policy.scorePrivate) return false;
    if (task || isExternalActor(row.author)) return true;
    return (yield* db.first("SELECT 1 FROM tasks WHERE id = ?", row.re ?? row.id)) !== undefined;
  });

const currentLabel = (db: Db, id: string, revision: number, policy: RiskPolicy) =>
  Effect.map(
    db.first<{ status: RiskStatus; max_score: number | null }>(
      "SELECT status, max_score FROM message_risk WHERE message_id = ? AND revision = ?",
      id,
      revision,
    ),
    (r): RiskLabel | undefined => (r ? labelFor(r.status, r.max_score, policy.threshold) : undefined),
  );

/** Supersede older pending revisions and insert this one's row, carrying a held wake forward. */
const insertQueued = (db: Db, row: QueueRow, now: number, force: boolean) =>
  Effect.gen(function* () {
    const { n } = yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM message_risk WHERE message_id = ? AND deferred = 1", row.id);
    const carried = n > 0;
    yield* db.run(
      `UPDATE message_risk SET status = 'skipped', last_error = 'superseded by a newer revision', deferred = 0
       WHERE message_id = ? AND revision < ? AND status = 'pending'`,
      row.id,
      row.revision,
    );
    yield* db.run(
      `INSERT INTO message_risk (message_id, revision, status, attempts, next_at, deferred, created_at)
       VALUES (?, ?, 'pending', 0, ?, ?, ?)
       ON CONFLICT (message_id, revision) DO NOTHING`,
      row.id,
      row.revision,
      now + WORKFLOW_GRACE_MS,
      carried ? 1 : 0,
      now,
    );
    if (carried) yield* db.run("UPDATE message_risk SET deferred = 1 WHERE message_id = ? AND revision = ?", row.id, row.revision);
    if (force) {
      yield* db.run(
        `UPDATE message_risk SET status = 'pending', attempts = 0, next_at = ?, started_at = NULL, last_error = NULL
         WHERE message_id = ? AND revision = ?`,
        now + WORKFLOW_GRACE_MS,
        row.id,
        row.revision,
      );
    }
  });

/**
 * Queue the message's current revision for scoring, inside the writing
 * transaction, when it's scorable. A newer revision supersedes a pending
 * older one and carries its deferred wake. Returns whether a row is queued,
 * and whether the scope enforces (so the write must hold the message's wake).
 */
export const queueRisk = (
  db: Db,
  id: string,
  now: number,
  opts: { task?: boolean; force?: boolean } = {},
): Effect.Effect<{ queued: boolean; enforced: boolean }> =>
  Effect.gen(function* () {
    const row = yield* messageRow(db, id);
    if (!row) return { queued: false, enforced: false };
    const policy = yield* policyFor(db, row.channel);
    if (!(yield* scorable(db, row, policy, opts.task === true || opts.force === true))) return { queued: false, enforced: false };
    yield* insertQueued(db, row, now, opts.force === true);
    // An enforced scope fails closed from the start; shadow labels once scoring starts.
    if (policy.enforce) yield* setRiskLabel(db, id, (yield* currentLabel(db, id, row.revision, policy)) ?? "pending");
    return { queued: true, enforced: policy.enforce };
  });

/** A deleted message has nothing left to score: its pending revisions are skipped, and any held wake dropped. */
export const dropRisk = (db: Db, id: string) =>
  db.run(
    "UPDATE message_risk SET status = 'skipped', deferred = 0, last_error = 'message deleted' WHERE message_id = ? AND status = 'pending'",
    id,
  );

/** Hold a new message's wake until its score lands. */
export const deferWake = (db: Db, id: string) =>
  db.run("UPDATE message_risk SET deferred = 1 WHERE message_id = ? AND status = 'pending'", id);

/** Whether the message's wake (profiles' inboxes and `wait`; `message.posted` in phase 6) is held for its score. */
export const wakeDeferred = (db: Db, id: string): Effect.Effect<boolean> =>
  Effect.map(db.first("SELECT 1 FROM message_risk WHERE message_id = ? AND deferred = 1 LIMIT 1", id), (r) => r !== undefined);

/** SQL true when the message `idExpr` names has a held wake. */
export const wakeDeferredSql = (idExpr: string) =>
  `EXISTS (SELECT 1 FROM message_risk wr WHERE wr.message_id = ${idExpr} AND wr.deferred = 1)`;
