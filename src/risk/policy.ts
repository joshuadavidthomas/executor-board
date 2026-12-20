/**
 * A prompt-injection risk classifier, shadow first. Text agents may act on is
 * scored per revision: task roots, replies in task threads, every inbound
 * GitHub message, and attachment names (never file contents). The score is a
 * signal that only ever tightens controls: a low score never skips grants,
 * trust or approval.
 *
 * Each scope has a policy (`risk_policies`, scopes as grants name them; the
 * most specific wins). In shadow mode, the default, the board records scores
 * and the `board.risk` label and changes nothing else. Where a policy
 * enforces:
 *   high              the task can't be claimed (`blockedBy: ["risk"]`,
 *                     `approvalRequired`) until a member approves the
 *                     revision (approval.ts), and the message wakes no agent
 *   pending, failed,  fail closed: the task can't be claimed
 *   skipped           (`blockedBy: ["risk-pending"]`) and a new message's wake
 *                     (profiles' inboxes and `wait`) waits for its score; a
 *                     low score releases it (score.ts). Failed and skipped
 *                     need approval, which clears them; nothing clears
 *                     pending but its score
 * Members reading as themselves still see everything. approval.ts decides
 * what holds a task, from these and the rest.
 *
 * This file is the policy and how scores read; queue.ts queues revisions in
 * the writing transaction, and score.ts records what the classifier said.
 */
import { Effect } from "effect";
import { mostSpecificScope, policyCovers } from "../access.ts";
import type { Db } from "../db.ts";

export const RISK_LABEL = "board.risk";
export const DEFAULT_THRESHOLD = 0.5;

export type RiskStatus = "pending" | "scored" | "failed" | "skipped";
/** The `board.risk` label, and `risk.status` on messages and tasks. */
export type RiskLabel = "pending" | "low" | "high" | "failed" | "skipped";

export type RiskPolicy = {
  /** The policy row this came from, or null for the defaults. */
  scope: string | null;
  threshold: number;
  enforce: boolean;
  scorePrivate: boolean;
};

type PolicyRow = { scope: string; threshold: number; enforce: number; score_private: number };

const DEFAULT_POLICY: RiskPolicy = { scope: null, threshold: DEFAULT_THRESHOLD, enforce: false, scorePrivate: false };

const policyOut = (row: PolicyRow): RiskPolicy => ({
  scope: row.scope,
  threshold: row.threshold,
  enforce: row.enforce === 1,
  scorePrivate: row.score_private === 1,
});

/** Every policy row, for picking several channels' policies from one read. */
export const policyRows = (db: Db) => db.all<PolicyRow>("SELECT scope, threshold, enforce, score_private FROM risk_policies");

/** The policy among `rows` for a channel or scope: the most specific row covering it, or the defaults. */
export const pickPolicy = (rows: readonly PolicyRow[], target: string): RiskPolicy => {
  const best = mostSpecificScope(rows, target);
  return best ? policyOut(best) : DEFAULT_POLICY;
};

/** The policy for a channel or scope: exact, then the longest subtree, then "/", or the defaults. */
export const policyFor = (db: Db, target: string): Effect.Effect<RiskPolicy> =>
  Effect.map(policyRows(db), (rows) => pickPolicy(rows, target));

export function labelFor(status: RiskStatus, maxScore: number | null, threshold: number): RiskLabel {
  if (status !== "scored") return status;
  return (maxScore ?? 0) >= threshold ? "high" : "low";
}

/** Set or clear the `board.risk` label; a deleted message keeps no labels. */
export const setRiskLabel = (db: Db, id: string, value: RiskLabel | null) =>
  value === null
    ? db.run("DELETE FROM labels WHERE message_id = ? AND key = ?", id, RISK_LABEL)
    : db.run(
        `INSERT INTO labels (message_id, key, value)
         SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ? AND deleted_at IS NULL)
         ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value`,
        id,
        RISK_LABEL,
        value,
        id,
      );

export type RiskOut = {
  status: RiskLabel;
  revision: number;
  maxScore?: number;
  scores?: Record<string, number>;
  model?: string;
  version?: string;
};

type RiskRow = {
  message_id: string;
  revision: number;
  status: RiskStatus;
  model: string | null;
  version: string | null;
  scores: string | null;
  max_score: number | null;
};

const riskOut = (r: RiskRow, threshold: number): RiskOut => ({
  status: labelFor(r.status, r.max_score, threshold),
  revision: r.revision,
  ...(r.max_score !== null ? { maxScore: r.max_score } : {}),
  ...(r.scores ? { scores: JSON.parse(r.scores) as Record<string, number> } : {}),
  ...(r.model ? { model: r.model } : {}),
  ...(r.version ? { version: r.version } : {}),
});

/** Each message's latest risk row, as callers see it; unscored messages have none. */
export const riskOf = (db: Db, messages: readonly { id: string; channel: string }[]): Effect.Effect<Map<string, RiskOut>> =>
  Effect.gen(function* () {
    if (messages.length === 0) return new Map();
    const rows = yield* db.all<RiskRow>(
      `SELECT r.message_id, r.revision, r.status, r.model, r.version, r.scores, r.max_score FROM message_risk r
       WHERE r.message_id IN (SELECT value FROM json_each(?))
         AND r.revision = (SELECT MAX(r2.revision) FROM message_risk r2 WHERE r2.message_id = r.message_id)`,
      JSON.stringify(messages.map((m) => m.id)),
    );
    if (rows.length === 0) return new Map();
    const policies = yield* policyRows(db);
    const channels = new Map(messages.map((m) => [m.id, m.channel]));
    return new Map(rows.map((r) => [r.message_id, riskOut(r, pickPolicy(policies, channels.get(r.message_id)!).threshold)]));
  });

/**
 * Why risk holds a task's root, where its scope enforces: `risk` for a high
 * score, `risk-pending` for a revision not yet scored (pending, failed or
 * skipped). Undefined in shadow mode, for a low score, or for an unscored root.
 */
export function riskHold(
  risk: { status: string; revision: number } | undefined,
  revision: number,
  policy: RiskPolicy,
): "risk" | "risk-pending" | undefined {
  if (!policy.enforce || !risk || risk.revision !== revision) return undefined;
  if (risk.status === "low") return undefined;
  return risk.status === "high" ? "risk" : "risk-pending";
}

/**
 * Bring the `board.risk` label of scored messages in channels `scope` covers
 * up to date with their policy's threshold, after a policy changes.
 */
export const relabel = (db: Db, scope: string) =>
  Effect.gen(function* () {
    const rows = (yield* db.all<{ id: string; channel: string; max_score: number }>(
      `SELECT m.id, m.channel, r.max_score FROM message_risk r JOIN messages m ON m.id = r.message_id AND m.revision = r.revision
       WHERE r.status = 'scored' AND m.deleted_at IS NULL`,
    )).filter((r) => policyCovers(scope, r.channel));
    const policies = yield* policyRows(db);
    for (const r of rows) yield* setRiskLabel(db, r.id, labelFor("scored", r.max_score, pickPolicy(policies, r.channel).threshold));
  });
