import type { SqlReader } from "apps";
import { mostSpecificScope } from "./access.js";
import { BoardError } from "./errors.js";
import { isProfileId } from "./identity.js";
import { policyFor, riskHold, riskOf, type RiskPolicy } from "./risk.js";
import { requireTrustedRoot, trustedSql, trustOfMessage } from "./trust.js";

// What holds a task, and what an approval clears. A task requires approval
// (`approvalRequired`) when:
//   its root is GitHub content the board doesn't trust   (approval never clears this)
//   risk is enforced and its root scored high, or its score failed or was skipped
//   its channel's approval policy is `all`, or `agent-created` and its owner is a profile
//
// An approval is a `task_approvals` row that isn't revoked, for the root's
// current revision: editing the root makes it stop counting. A valid approval
// clears the `risk` hold (and `risk-pending` for a failed or skipped score) and
// the `unapproved` hold. It never clears untrusted content, grants, or a score
// still pending: pending waits for its score. Where risk is enforced, a high
// score the approver didn't see (the approval recorded another risk label in
// `risk_seen`) cancels the approval.
//
// The board enforces who may approve (approval-tools in tasks.ts) and which
// revision. It can't tell whether a person pressed the button.

export const APPROVAL_REQUIRES = ["none", "agent-created", "all"] as const;
export type ApprovalRequire = (typeof APPROVAL_REQUIRES)[number];
export type ApprovalPolicy = { scope: string | null; require: ApprovalRequire };

/** The approval policy for a channel or scope: the most specific row covering it, or `none`. */
export function approvalPolicyFor(sql: SqlReader, target: string): ApprovalPolicy {
  const rows = sql.exec<{ scope: string; require: ApprovalRequire }>("SELECT scope, require FROM approval_policies").toArray();
  return mostSpecificScope(rows, target) ?? { scope: null, require: "none" };
}

export type ValidApproval = { id: string; revision: number; approvedBy: string; approvedAt: number };

/**
 * Each task's approval that counts: not revoked, for its root's current
 * revision, and not overtaken by a high risk score the approver didn't see
 * where risk is enforced (an approval given while the score was pending
 * doesn't stand once the score comes back high).
 */
export function validApprovals(sql: SqlReader, ids: readonly string[]): Map<string, ValidApproval> {
  if (ids.length === 0) return new Map();
  const rows = sql
    .exec<{ id: string; task_id: string; revision: number; approved_by: string; approved_at: number; channel: string; risk_seen: string | null; max_score: number | null }>(
      `SELECT a.id, a.task_id, a.revision, a.approved_by, a.approved_at, m.channel, a.risk_seen, r.max_score FROM task_approvals a
       JOIN messages m ON m.id = a.task_id AND m.revision = a.revision
       LEFT JOIN message_risk r ON r.message_id = a.task_id AND r.revision = a.revision AND r.status = 'scored'
       WHERE a.revoked_at IS NULL AND a.task_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    )
    .toArray();
  const overtaken = (r: (typeof rows)[number]) => {
    if (r.max_score === null || r.risk_seen === "high") return false;
    const policy = policyFor(sql, r.channel);
    return policy.enforce && r.max_score >= policy.threshold;
  };
  return new Map(
    rows.filter((r) => !overtaken(r)).map((r) => [r.task_id, { id: r.id, revision: r.revision, approvedBy: r.approved_by, approvedAt: r.approved_at }]),
  );
}

export type Hold = "external-untrusted" | "risk" | "risk-pending" | "unapproved";

export type GateInput = {
  owner: string;
  /** The root is GitHub content the board doesn't trust. */
  untrusted: boolean;
  /** The root's latest risk row, as `riskOf` reports it. */
  risk: { status: string; revision: number } | undefined;
  /** The root's current revision. */
  revision: number;
  riskPolicy: RiskPolicy;
  require: ApprovalRequire;
  approved: boolean;
};

/**
 * The one statement of what holds a task from being executed, in JS; `gateSql`
 * says the same over many rows. `blockedBy` names each hold left after a valid
 * approval: `external-untrusted`, `risk`, `risk-pending`, and `unapproved`
 * when the channel's policy wants an approval it doesn't have.
 */
export function gate(g: GateInput): { blockedBy: Hold[]; approvalRequired: boolean } {
  const hold = riskHold(g.risk, g.revision, g.riskPolicy);
  const riskNeedsApproval = hold === "risk" || (hold === "risk-pending" && g.risk?.status !== "pending");
  const policyNeedsApproval = g.require === "all" || (g.require === "agent-created" && isProfileId(g.owner));
  const blockedBy: Hold[] = [];
  if (g.untrusted) blockedBy.push("external-untrusted");
  if (hold && !(riskNeedsApproval && g.approved)) blockedBy.push(hold);
  if (policyNeedsApproval && !g.approved) blockedBy.push("unapproved");
  return { blockedBy, approvalRequired: g.untrusted || riskNeedsApproval || policyNeedsApproval };
}

type TaskRef = { id: string; channel: string; owner: string };

/** A task's gate, read from storage, with its root's revision, risk and valid approval. */
export function taskGate(sql: SqlReader, task: TaskRef) {
  const revision = sql.exec<{ revision: number }>("SELECT revision FROM messages WHERE id = ?", task.id).one().revision;
  const risk = riskOf(sql, [task]).get(task.id);
  const trust = trustOfMessage(sql, task.id);
  const approval = validApprovals(sql, [task.id]).get(task.id);
  const g = gate({
    owner: task.owner,
    untrusted: trust !== undefined && trust.trust !== "trusted",
    risk,
    revision,
    riskPolicy: policyFor(sql, task.channel),
    require: approvalPolicyFor(sql, task.channel).require,
    approved: approval !== undefined,
  });
  return { ...g, revision, risk, approval };
}

/**
 * Throw unless the task itself may be claimed or worked now: `external_root`
 * for an untrusted root, `risk_held` for a risk hold an approval hasn't
 * cleared (or a score still pending, which nothing but its score clears), and
 * `approval_required` where the channel's policy wants an approval for the
 * root's current revision. Every claim step checks this again, so revoking or
 * outdating an approval stops a claim at its next step.
 */
export function requireExecutable(sql: SqlReader, task: TaskRef) {
  requireTrustedRoot(sql, task.id, "claim");
  const g = taskGate(sql, task);
  if (g.blockedBy.includes("risk-pending") || g.blockedBy.includes("risk")) {
    const status = g.risk?.status;
    throw new BoardError(
      "risk_held",
      status === "pending"
        ? `Task ${task.id}'s root hasn't been scored for prompt-injection risk yet (\`board.risk=pending\`) where risk is enforced, so it can't be claimed until it is. An approval doesn't skip scoring.`
        : status === "high"
          ? `Task ${task.id}'s root scored as a likely prompt injection (\`board.risk=high\`) where risk is enforced, so it can't be claimed until a member with task.approve approves revision ${g.revision} (\`tasks.approve\`).`
          : `Task ${task.id}'s root couldn't be scored for prompt-injection risk (\`board.risk=${status}\`) where risk is enforced, so it can't be claimed until it's scored (\`risk.rescore\`) or a member with task.approve approves revision ${g.revision}.`,
    );
  }
  if (g.blockedBy.includes("unapproved")) {
    throw new BoardError(
      "approval_required",
      `#${task.channel}'s approval policy requires a member's approval of task ${task.id} at revision ${g.revision} before it can be claimed or worked (\`tasks.approve\`, which takes task.approve).`,
    );
  }
}

/**
 * The gate as SQL over the task row `alias`, for queries over many tasks:
 * `executable` (a claim from a channel; trust included) and `needsApproval`
 * (requires approval and has no valid one). `channels` are those the rows can
 * be in; their risk and approval policies are bound as JSON.
 */
export function gateSql(sql: SqlReader, alias: string, channels: readonly string[]) {
  const settings: Record<string, { t?: number; r?: ApprovalRequire }> = {};
  for (const channel of channels) {
    const risk = policyFor(sql, channel);
    const { require } = approvalPolicyFor(sql, channel);
    if (!risk.enforce && require === "none") continue;
    settings[channel] = { ...(risk.enforce ? { t: risk.threshold } : {}), ...(require !== "none" ? { r: require } : {}) };
  }
  const json = JSON.stringify(settings);
  const setting = (key: "t" | "r") => `json_extract(?, '$."' || ${alias}.channel || '".${key}')`;
  const threshold = setting("t");
  const riskAt = (condition: string) =>
    `EXISTS (SELECT 1 FROM messages rm JOIN message_risk rr ON rr.message_id = rm.id AND rr.revision = rm.revision
      WHERE rm.id = ${alias}.id AND ${threshold} IS NOT NULL AND (${condition}))`;
  const pending = riskAt("rr.status = 'pending'");
  const riskNeeds = riskAt(`rr.status IN ('failed', 'skipped') OR (rr.status = 'scored' AND rr.max_score >= ${threshold})`);
  const policyNeeds = `(${setting("r")} IS 'all' OR (${setting("r")} IS 'agent-created' AND instr(${alias}.owner, '+') > 0))`;
  // Mirrors validApprovals: a high score the approver didn't see cancels the approval where risk is enforced.
  const approved = `EXISTS (SELECT 1 FROM task_approvals ta JOIN messages am ON am.id = ta.task_id AND am.revision = ta.revision
      WHERE ta.task_id = ${alias}.id AND ta.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM message_risk ar WHERE ar.message_id = ta.task_id AND ar.revision = ta.revision
          AND ar.status = 'scored' AND ${threshold} IS NOT NULL AND ar.max_score >= ${threshold} AND ta.risk_seen IS NOT 'high'))`;
  const trusted = trustedSql(`${alias}.id`);
  // Every placeholder here is the settings JSON.
  const bind = (text: string) => ({ sql: text, bindings: Array<string>(text.split("?").length - 1).fill(json) });
  return {
    executable: bind(`(${trusted} AND NOT ${pending} AND (${approved} OR (NOT ${riskNeeds} AND NOT ${policyNeeds})))`),
    needsApproval: bind(`((NOT ${trusted} OR ${riskNeeds} OR ${policyNeeds}) AND NOT ${approved})`),
  };
}
