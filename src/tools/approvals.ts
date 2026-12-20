/**
 * Approvals: `tasks.approve` and `tasks.revokeApproval` on a task, and the
 * per-scope policy (`approvals.configure`, `approvals.status`). Approving,
 * revoking and configuring are page-only: a member on the board's page, as
 * themselves. The rules are in approval.ts.
 */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { readAs, requirePage } from "../acting.ts";
import { principalOf, requireAccess, validateScope } from "../access.ts";
import { APPROVAL_REQUIRES, approvalPolicyFor, taskGate, type ApprovalRequire } from "../approval.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure, type BoardError } from "../errors.ts";
import { BOARD_ACTOR, type Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import { described } from "../shapes.ts";
import { Task } from "../shapes/tasks.ts";
import { requireNotSelf } from "../tasks/approver.ts";
import { taskOut } from "../tasks/out.ts";
import type { TaskRow } from "../tasks/rows.ts";
import { onTask } from "../tasks/steps.ts";
import { requireTrustedRoot } from "../trust.ts";
import { configureScope, ScopeField, scopeChannel } from "./scope.ts";
import { TaskId } from "./task-fields.ts";

const opt = Schema.optionalKey;

export const Approve = Tool.make("tasks.approve", {
  description:
    "Approve a task's root at its current revision, so a task that requires approval (`approvalRequired`) can be claimed: it clears a high (or unscorable) risk score where risk is enforced, and the channel's approval policy (`approvals.configure`). It never clears untrusted GitHub content or a risk score still pending. Editing the root makes the approval stop counting. Takes `read` and `task.approve` in the task's channel. Only on the board's page; agents get `page_only`. Where the policy sets `requireOtherApprover`, the approver can't be the task's owner, its root's author, its assignee or its claim's holder. Pass `revision` to approve only that revision. Approving an approved revision again changes nothing.",
  parameters: Schema.Struct({
    id: TaskId,
    revision: opt(described(Schema.Finite, "Approve only if the root is at this revision; else `revision_conflict`")),
    note: opt(described(Schema.String, "Why, for the record; it's in the `task.approved` event")),
  }),
  success: Task,
  failure: BoardFailure,
});

export const RevokeApproval = Tool.make("tasks.revokeApproval", {
  description:
    "Revoke the approval of a task's current revision, so it requires approval again; a claim on it fails at its next step. Takes `read` and `task.approve` in the task's channel, or being the member who approved it. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    id: TaskId,
    note: opt(described(Schema.String, "Why; it's in the `task.approval_revoked` event")),
  }),
  success: Task,
  failure: BoardFailure,
});

const ApprovalStatus = Schema.Struct({
  scope: Schema.String,
  require: described(
    Schema.String,
    "`none` (approval only where trust or risk asks for it), `agent-created` (also every task a profile owns) or `all` (every task)",
  ),
  requireOtherApprover: described(
    Schema.Boolean,
    "Whether the approver must be someone other than the task's owner, its root's author, its assignee and its claim's holder",
  ),
  policyScope: opt(described(Schema.String, "The scope of the policy that applies; absent when the default (`none`) does")),
});

export const Configure = Tool.make("approvals.configure", {
  description:
    "Set which tasks need a member's approval before they're claimed, for a scope (`/`, a channel, or a subtree such as `www/`; the most specific wins): `none` (the default; only where trust or risk asks), `agent-created` (also every task a profile owns) or `all`; and with `requireOtherApprover`, whether someone other than those behind the task must approve it (by default a member may approve their own task). An omitted field keeps its value. Takes `manage` on the scope. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    scope: ScopeField,
    require: opt(described(Schema.String, "`none`, `agent-created` or `all`")),
    requireOtherApprover: opt(Schema.Boolean),
  }),
  success: ApprovalStatus,
  failure: BoardFailure,
});

export const Status = Tool.make("approvals.status", {
  description: "Show the approval policy that applies to a scope, and the scope of the policy it comes from.",
  parameters: Schema.Struct({ scope: opt(ScopeField) }),
  success: ApprovalStatus,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

const statusOf = (db: Db, scope: string) =>
  Effect.map(approvalPolicyFor(db, scope), (p) => ({
    scope,
    require: p.require,
    requireOtherApprover: p.requireOtherApprover,
    ...(p.scope ? { policyScope: p.scope } : {}),
  }));

/** Log an approval change on the task's thread. */
const approvalEvent = (db: Db, actor: Actor, task: TaskRow, type: string, payload: Record<string, unknown>, now: number) =>
  appendEvent(db, { type, actor, channel: task.channel, messageId: task.id, threadId: task.id, payload: { state: task.state, ...payload } }, now);

/** Change a task's approvals from the page, in one transaction; return the task as the member sees it. */
const approvalChange = (
  db: Db,
  action: string,
  input: { id: string },
  work: (actor: Actor, task: TaskRow, now: number) => Effect.Effect<void, BoardError>,
) =>
  Effect.flatMap(requirePage(action), () =>
    onTask(db, input, (actor, task, now) => Effect.andThen(work(actor, task, now), taskOut(db, task, actor, now))),
  );

const recordApproval = (db: Db, actor: Actor, task: TaskRow, g: { revision: number; risk?: { revision: number; status: string } | undefined }, note: string | undefined, now: number) =>
  Effect.gen(function* () {
    // An active approval a later high score overtook still holds the revision's slot: retire it.
    yield* db.run(
      "UPDATE task_approvals SET revoked_at = ?, revoked_by = ?, revoke_note = 'overtaken by a later high risk score' WHERE task_id = ? AND revision = ? AND revoked_at IS NULL",
      now,
      BOARD_ACTOR.id,
      task.id,
      g.revision,
    );
    yield* db.run(
      "INSERT INTO task_approvals (id, task_id, revision, approved_by, approved_at, note, risk_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
      `apr_${crypto.randomUUID()}`,
      task.id,
      g.revision,
      actor.id,
      now,
      note ?? null,
      g.risk?.revision === g.revision ? g.risk.status : null,
    );
    yield* approvalEvent(db, actor, task, "task.approved", { revision: g.revision, ...(note ? { note } : {}) }, now);
  });

export const approve = (db: Db, input: Tool.Parameters<typeof Approve>) =>
  approvalChange(db, "approve tasks", input, (actor, task, now) =>
    Effect.gen(function* () {
      yield* requireAccess(db, actor, task.channel, "task.approve", yield* requireAccess(db, actor, task.channel, "read"));
      if (task.state === "completed" || task.state === "canceled") {
        return yield* boardError("task_finished", `${task.id} is ${task.state}; there's nothing to approve.`);
      }
      yield* requireTrustedRoot(db, task.id, "approve");
      const g = yield* taskGate(db, task);
      if (input.revision !== undefined && input.revision !== g.revision) {
        return yield* boardError("revision_conflict", `${task.id}'s root is at revision ${g.revision}, not ${input.revision}. Read it again before approving.`);
      }
      if (!g.approvalRequired) {
        return yield* boardError("approval_not_required", `${task.id} doesn't require approval: its channel's policy doesn't ask for one, and risk doesn't hold it.`);
      }
      if (g.policy.requireOtherApprover) yield* requireNotSelf(db, actor, task, now);
      if (!g.approval) yield* recordApproval(db, actor, task, g, input.note, now);
    }),
  );

export const revokeApproval = (db: Db, input: Tool.Parameters<typeof RevokeApproval>) =>
  approvalChange(db, "revoke approvals", input, (actor, task, now) =>
    Effect.gen(function* () {
      const access = yield* requireAccess(db, actor, task.channel, "read");
      const { approval, revision } = yield* taskGate(db, task);
      if (!approval) return yield* boardError("not_approved", `${task.id} has no approval of its current revision (${revision}) to revoke.`);
      if (principalOf(approval.approvedBy) !== actor.principal) yield* requireAccess(db, actor, task.channel, "task.approve", access);
      yield* db.run(
        "UPDATE task_approvals SET revoked_at = ?, revoked_by = ?, revoke_note = ? WHERE id = ?",
        now,
        actor.id,
        input.note ?? null,
        approval.id,
      );
      const payload = { revision, approvedBy: approval.approvedBy, ...(input.note ? { note: input.note } : {}) };
      yield* approvalEvent(db, actor, task, "task.approval_revoked", payload, now);
    }),
  );

const requireValue = (raw: string | undefined) =>
  pure(() => {
    if (raw !== undefined && !(APPROVAL_REQUIRES as readonly string[]).includes(raw)) {
      throw boardError("invalid_input", "`require` is `none`, `agent-created` or `all`.");
    }
    return raw as ApprovalRequire | undefined;
  });

export const configure = (db: Db, input: Tool.Parameters<typeof Configure>) =>
  configureScope(db, input, "its approval policy", (actor, scope, now) =>
    Effect.gen(function* () {
      const given = yield* requireValue(input.require);
      const current = yield* db.first<{ require: ApprovalRequire; require_other_approver: number }>(
        "SELECT require, require_other_approver FROM approval_policies WHERE scope = ?",
        scope,
      );
      const require = given ?? current?.require ?? "none";
      const other = input.requireOtherApprover ?? current?.require_other_approver === 1;
      yield* db.run(
        `INSERT INTO approval_policies (scope, require, require_other_approver, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET require = excluded.require, require_other_approver = excluded.require_other_approver,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        scope,
        require,
        other ? 1 : 0,
        actor.id,
        now,
      );
      const payload = { scope, require, requireOtherApprover: other };
      yield* appendEvent(db, { type: "approval.configured", actor, channel: scopeChannel(scope), payload }, now);
      return yield* statusOf(db, scope);
    }),
  );

export const status = (db: Db, input: Tool.Parameters<typeof Status>) =>
  readAs(db, {}, () => Effect.flatMap(pure(() => validateScope(input.scope ?? "/")), (scope) => statusOf(db, scope)));
