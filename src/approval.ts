/**
 * What holds a task, and what an approval clears. A task requires approval
 * (`approvalRequired`) when:
 *   its root is GitHub content the board doesn't trust   (approval never clears this)
 *   risk is enforced and its root scored high, or its score failed or was skipped
 *   its channel's approval policy is `all`, or `agent-created` and its owner is a profile
 *
 * An approval is a `task_approvals` row that isn't revoked, for the root's
 * current revision: editing the root makes it stop counting. A valid approval
 * clears the `risk` hold (and `risk-pending` for a failed or skipped score) and
 * the `unapproved` hold. It never clears untrusted content, grants, or a score
 * still pending. Where risk is enforced, a high score the approver didn't see
 * (the approval recorded another risk label in `risk_seen`) cancels the
 * approval.
 *
 * Approving is page-only (tools/approvals.ts), so an agent using a member's
 * connection can't approve. Who may approve is a member with `task.approve`;
 * a policy with `requireOtherApprover` also refuses anyone behind the task.
 */
import { Effect } from "effect";
import { mostSpecificScope } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import { isProfileId } from "./identity.ts";
import { pickPolicy, policyFor, policyRows, riskHold, riskOf, type RiskPolicy } from "./risk/policy.ts";
import { requireTrustedRoot, trustedSql, trustOfMessage } from "./trust.ts";

export const APPROVAL_REQUIRES = ["none", "agent-created", "all"] as const;
export type ApprovalRequire = (typeof APPROVAL_REQUIRES)[number];
export type ApprovalPolicy = { scope: string | null; require: ApprovalRequire; requireOtherApprover: boolean };

type PolicyRow = { scope: string; require: ApprovalRequire; require_other_approver: number };

const approvalRows = (db: Db) => db.all<PolicyRow>("SELECT scope, require, require_other_approver FROM approval_policies");

const pickApproval = (rows: readonly PolicyRow[], target: string): ApprovalPolicy => {
  const row = mostSpecificScope(rows, target);
  return row
    ? { scope: row.scope, require: row.require, requireOtherApprover: row.require_other_approver === 1 }
    : { scope: null, require: "none", requireOtherApprover: false };
};

/** The approval policy for a channel or scope: the most specific row covering it, or `none`. */
export const approvalPolicyFor = (db: Db, target: string): Effect.Effect<ApprovalPolicy> =>
  Effect.map(approvalRows(db), (rows) => pickApproval(rows, target));

export type ValidApproval = { id: string; revision: number; approvedBy: string; approvedAt: number };

type ApprovalRow = {
  id: string;
  task_id: string;
  revision: number;
  approved_by: string;
  approved_at: number;
  channel: string;
  risk_seen: string | null;
  max_score: number | null;
};

/**
 * Each task's approval that counts: not revoked, for its root's current
 * revision, and not overtaken by a high risk score the approver didn't see
 * where risk is enforced (an approval given while the score was pending
 * doesn't stand once the score comes back high).
 */
export const validApprovals = (db: Db, ids: readonly string[]): Effect.Effect<Map<string, ValidApproval>> =>
  Effect.gen(function* () {
    if (ids.length === 0) return new Map();
    const rows = yield* db.all<ApprovalRow>(
      `SELECT a.id, a.task_id, a.revision, a.approved_by, a.approved_at, m.channel, a.risk_seen, r.max_score FROM task_approvals a
       JOIN messages m ON m.id = a.task_id AND m.revision = a.revision
       LEFT JOIN message_risk r ON r.message_id = a.task_id AND r.revision = a.revision AND r.status = 'scored'
       WHERE a.revoked_at IS NULL AND a.task_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    );
    if (rows.length === 0) return new Map();
    const policies = yield* policyRows(db);
    const overtaken = (r: ApprovalRow) => {
      if (r.max_score === null || r.risk_seen === "high") return false;
      const policy = pickPolicy(policies, r.channel);
      return policy.enforce && r.max_score >= policy.threshold;
    };
    return new Map(
      rows
        .filter((r) => !overtaken(r))
        .map((r) => [r.task_id, { id: r.id, revision: r.revision, approvedBy: r.approved_by, approvedAt: r.approved_at }]),
    );
  });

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

/** A task's gate, read from storage, with its root's revision, risk, valid approval and approval policy. */
export const taskGate = (db: Db, task: TaskRef) =>
  Effect.gen(function* () {
    const { revision } = yield* db.one<{ revision: number }>("SELECT revision FROM messages WHERE id = ?", task.id);
    const risk = (yield* riskOf(db, [task])).get(task.id);
    const trust = yield* trustOfMessage(db, task.id);
    const approval = (yield* validApprovals(db, [task.id])).get(task.id);
    const policy = yield* approvalPolicyFor(db, task.channel);
    const g = gate({
      owner: task.owner,
      untrusted: trust !== undefined && trust.trust !== "trusted",
      risk,
      revision,
      riskPolicy: yield* policyFor(db, task.channel),
      require: policy.require,
      approved: approval !== undefined,
    });
    return { ...g, revision, risk, approval, policy };
  });

const riskHeldMessage = (task: TaskRef, status: string | undefined, revision: number) =>
  status === "pending"
    ? `Task ${task.id}'s root hasn't been scored for prompt-injection risk yet (\`board.risk=pending\`) where risk is enforced, so it can't be claimed until it is. An approval doesn't skip scoring.`
    : status === "high"
      ? `Task ${task.id}'s root scored as a likely prompt injection (\`board.risk=high\`) where risk is enforced, so it can't be claimed until a member with task.approve approves revision ${revision} (\`tasks.approve\`).`
      : `Task ${task.id}'s root couldn't be scored for prompt-injection risk (\`board.risk=${status}\`) where risk is enforced, so it can't be claimed until it's scored (\`risk.rescore\`, by a member who manages the channel) or a member with task.approve approves revision ${revision}.`;

/**
 * Fail unless the task itself may be claimed or worked now: `external_root`
 * for an untrusted root, `risk_held` for a risk hold an approval hasn't
 * cleared (or a score still pending, which nothing but its score clears), and
 * `approval_required` where the channel's policy wants an approval for the
 * root's current revision. Every claim step checks this again, so revoking or
 * outdating an approval stops a claim at its next step.
 */
export const requireExecutable = (db: Db, task: TaskRef): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    yield* requireTrustedRoot(db, task.id, "claim");
    const g = yield* taskGate(db, task);
    if (g.blockedBy.includes("risk-pending") || g.blockedBy.includes("risk")) {
      return yield* boardError("risk_held", riskHeldMessage(task, g.risk?.status, g.revision));
    }
    if (g.blockedBy.includes("unapproved")) {
      return yield* boardError(
        "approval_required",
        `#${task.channel}'s approval policy requires a member's approval of task ${task.id} at revision ${g.revision} before it can be claimed or worked (\`tasks.approve\`, which takes task.approve).`,
      );
    }
  });

/** Each channel's enforced risk threshold and approval requirement, as the JSON `gateSql` binds. */
const gateSettings = (db: Db, channels: readonly string[]) =>
  Effect.gen(function* () {
    const risks = yield* policyRows(db);
    const approvals = yield* approvalRows(db);
    const settings: Record<string, { t?: number; r?: ApprovalRequire }> = {};
    for (const channel of channels) {
      const risk = pickPolicy(risks, channel);
      const { require } = pickApproval(approvals, channel);
      if (!risk.enforce && require === "none") continue;
      settings[channel] = { ...(risk.enforce ? { t: risk.threshold } : {}), ...(require !== "none" ? { r: require } : {}) };
    }
    return JSON.stringify(settings);
  });

/**
 * The gate as SQL over the task row `alias`, for queries over many tasks:
 * `executable` (a claim from a channel; trust included) and `needsApproval`
 * (requires approval and has no valid one). `channels` are those the rows can
 * be in; their risk and approval policies are bound as JSON.
 */
export const gateSql = (db: Db, alias: string, channels: readonly string[]) =>
  Effect.map(gateSettings(db, channels), (json) => {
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
  });
