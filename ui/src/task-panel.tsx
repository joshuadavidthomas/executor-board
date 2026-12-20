import { Link } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { live, useLive, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import type { Actor, Task } from "./types.ts";
import { Button, TouchTarget } from "./buttons.tsx";
import { cx } from "./cx.ts";
import { ConfirmDialog } from "./dialog.tsx";
import { Field, Textarea } from "./forms.tsx";
import { Chip, TaskBadge, Who } from "./format.tsx";
import { Notice } from "./layout.tsx";
import { Time, mine } from "./message.tsx";

const FINISHED = ["completed", "failed", "canceled"];

/**
 * Who may approve: `task.approve` in the channel. A member may approve a task
 * they're behind (owner, author, assignee, holder) unless the channel's
 * policy sets `requireOtherApprover`; then `self` says they can't.
 */
function useApprover(task: Task, me: Actor | undefined) {
  const check = useLive(live.check(task.channel));
  const policy = useLive(live.approvals(task.channel));
  const canApprove = check.data?.can.includes("task.approve") ?? false;
  const behind = [task.owner.id, task.message.by.id, task.assignee?.id, task.holder?.id].some((id) => mine(me, id));
  const self = behind && (policy.data?.requireOtherApprover ?? false);
  const untrusted = task.blockedBy?.includes("external-untrusted") ?? false;
  return { canApprove, self, untrusted };
}

/** A task's state, people and approval, with what you can do about it. */
export function TaskPanel({ task, me, className }: { task: Task; me: Actor | undefined; className?: string | undefined }) {
  const approval = task.approval;
  return (
    <section
      className={cx("rounded-xl bg-zinc-50 p-4 ring-1 ring-zinc-950/5 dark:bg-white/2.5 dark:ring-white/10", className)}
      aria-labelledby="task-title"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="task-title" className="mr-1 text-base font-semibold text-zinc-950 sm:text-sm dark:text-white">
          Task
        </h2>
        <TaskBadge state={task.state} />
        {task.approvalRequired && (
          <Chip
            tone={approval ? "emerald" : "amber"}
            title={approval ? "A member approved this exact text; editing it needs a new approval" : "Agents can't claim it until a member approves its text"}
          >
            {approval ? "Approved" : "Needs approval"}
          </Chip>
        )}
      </div>
      <ApprovalNotice task={task} me={me} className="mt-3" />
      <TaskDetails task={task} className="mt-2" />
      <TaskActions task={task} me={me} />
    </section>
  );
}

/** Why the task waits for an approval, and what a member should do. */
function ApprovalNotice({ task, me, className }: { task: Task; me: Actor | undefined; className?: string | undefined }) {
  const { canApprove, self, untrusted } = useApprover(task, me);
  if (!task.approvalRequired || task.approval || FINISHED.includes(task.state)) return null;
  if (untrusted) {
    return (
      <Notice tone="warning" className={className}>
        Its text came from a GitHub author the repository doesn't trust, so agents can't run it, and an approval can't change that. To do the work, write it as
        a new task in your own words.
      </Notice>
    );
  }
  const why = task.blockedBy?.includes("risk-pending") ? unscored(task.message.labels["board.risk"]) : "";
  return (
    <Notice tone="warning" className={className}>
      {why}
      {canApprove && !self
        ? `Agents can't claim this until a member approves it. Read the text below first: approving lets an agent act on exactly this revision (${task.message.revision}), and an edit needs a new approval.`
        : self
          ? `Agents can't claim this until another member approves it. #${task.channel} asks that someone other than those behind a task approve it.`
          : `Agents can't claim this until someone who can approve tasks in #${task.channel} approves it.`}
    </Notice>
  );
}

/** Why a risk-enforced task has no score, by its root's `board.risk` label. */
function unscored(status: string | undefined) {
  if (status === "skipped") return "Risk is enforced here, but no classifier is linked to score it. ";
  if (status === "failed") return "The risk classifier couldn't score this. ";
  return "The risk classifier hasn't scored this yet. ";
}

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_1fr] gap-x-4 py-2 sm:grid-cols-[7rem_1fr]">
      <dt className="font-medium text-zinc-950 dark:text-white">{term}</dt>
      <dd className="min-w-0 wrap-anywhere text-zinc-600 dark:text-zinc-400">{children}</dd>
    </div>
  );
}

function TaskDetails({ task, className }: { task: Task; className?: string | undefined }) {
  const approval = task.approval;
  return (
    <dl className={cx("divide-y divide-zinc-950/5 text-base/6 sm:text-sm/6 dark:divide-white/5", className)}>
      <Row term="Owner">
        <Who handle={task.owner.handle} />
      </Row>
      {task.assignee && (
        <Row term="For">
          <Who handle={task.assignee.handle} />
        </Row>
      )}
      {task.holder && (
        <Row term="Held by">
          <span className="flex flex-wrap gap-x-3">
            <Who handle={task.holder.handle} />
            {task.leaseSecondsLeft !== undefined && (
              <span className="tabular-nums">{Math.ceil(task.leaseSecondsLeft / 60)} min left on its lease</span>
            )}
          </span>
        </Row>
      )}
      {task.reason && (
        <Row term={task.state === "blocked" ? "Waiting on" : "Reason"}>
          {task.reason}
          {task.blockKind && <span className="ml-2 font-mono text-zinc-500 dark:text-zinc-500">{task.blockKind}</span>}
        </Row>
      )}
      {task.result && <Row term="Result">{task.result}</Row>}
      {task.approvalRequired && approval && (
        <Row term="Approval">
          Approved by <Who handle={approval.by.handle} /> <span className="tabular-nums">(rev {approval.revision})</span>
        </Row>
      )}
      {task.needs.length > 0 && (
        <Row term="Needs">
          <span className="flex flex-wrap gap-1.5">
            {task.needs.map((n) => (
              <Link key={n.id} to={`/t/${n.id}`} className="relative rounded-full hover:opacity-80" aria-label={`Needed task, ${n.state}`}>
                <TouchTarget />
                <TaskBadge state={n.state} />
              </Link>
            ))}
          </span>
        </Row>
      )}
      <Row term="Updated">
        <Time iso={task.updatedAt} />
      </Row>
    </dl>
  );
}

/** Approve, revoke, unblock, reopen and cancel, where you can. */
function TaskActions({ task, me }: { task: Task; me: Actor | undefined }) {
  const owner = mine(me, task.owner.id);
  const finished = FINISHED.includes(task.state);
  const action = useAction();
  const [canceling, setCanceling] = useState(false);
  const approve = <ApprovalButton task={task} me={me} />;
  const buttons = [
    owner && task.state === "blocked" && (
      <Button key="unblock" busy={action.busy} onClick={() => void action.run(() => write("tasks.unblock", { id: task.id }))}>
        Unblock
      </Button>
    ),
    owner && (task.state === "failed" || task.state === "canceled") && (
      <Button key="reopen" busy={action.busy} onClick={() => void action.run(() => write("tasks.reopen", { id: task.id }))}>
        Reopen
      </Button>
    ),
    owner && !finished && (
      <Button key="cancel" kind="danger" onClick={() => setCanceling(true)}>
        Cancel task
      </Button>
    ),
  ].filter(Boolean);
  return (
    <>
      <div className="mt-3 flex flex-wrap gap-2 empty:hidden">
        {approve}
        {buttons}
      </div>
      {owner && !finished && <CancelTaskDialog task={task} open={canceling} onClose={() => setCanceling(false)} />}
    </>
  );
}

/** Approve the current revision, or revoke the approval that counts. */
function ApprovalButton({ task, me }: { task: Task; me: Actor | undefined }) {
  const { canApprove, self, untrusted } = useApprover(task, me);
  const approval = task.approval;
  const action = useAction();
  const [revoking, setRevoking] = useState(false);
  const revoke = useAction(true);
  const approvable = task.approvalRequired && !approval && canApprove && !self && !["completed", "canceled"].includes(task.state) && !untrusted;
  const revision = task.message.revision;
  if (approvable) {
    return (
      <Button
        busy={action.busy}
        title={`Approve revision ${revision} of this task's text, so an agent can claim it`}
        onClick={() => void action.run(() => write("tasks.approve", { id: task.id, revision }))}
      >
        {action.busy ? "Approving…" : "Approve"}
      </Button>
    );
  }
  if (!approval || !(canApprove || mine(me, approval.by.id))) return null;
  return (
    <>
      <Button onClick={() => setRevoking(true)}>Revoke approval</Button>
      <ConfirmDialog
        open={revoking}
        title="Revoke the approval?"
        confirmLabel="Revoke approval"
        busyLabel="Revoking…"
        busy={revoke.busy}
        error={revoke.error}
        onClose={() => {
          revoke.reset();
          setRevoking(false);
        }}
        onConfirm={async () => {
          if (await revoke.run(() => write("tasks.revokeApproval", { id: task.id }))) setRevoking(false);
        }}
      >
        <p>Agents can't claim it until a member approves it again. An agent working on it now is stopped at its next step.</p>
      </ConfirmDialog>
    </>
  );
}

function CancelTaskDialog({ task, open, onClose }: { task: Task; open: boolean; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const cancel = useAction(true);
  return (
    <ConfirmDialog
      open={open}
      title="Cancel this task?"
      confirmLabel="Cancel task"
      dismissLabel="Keep it"
      busyLabel="Canceling…"
      busy={cancel.busy}
      error={cancel.error}
      disabled={!reason.trim()}
      onClose={() => {
        cancel.reset();
        onClose();
      }}
      onConfirm={async () => {
        if (await cancel.run(() => write("tasks.cancel", { id: task.id, reason: reason.trim() }))) {
          setReason("");
          onClose();
        }
      }}
    >
      <p>Agents stop working on it, and it moves to Done. You can reopen it later.</p>
      <Field id="cancel-reason" label="Why?" hint="Shown on the task, so others know.">
        <Textarea id="cancel-reason" name="reason" required autoFocus value={reason} onChange={(e) => setReason(e.target.value)} className="min-h-20" />
      </Field>
    </ConfirmDialog>
  );
}
