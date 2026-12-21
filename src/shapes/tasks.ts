/** What task tools return, and `read` (which carries a thread's task). */
import { Schema } from "effect";
import { Actor, ActorRef, described, Message, Provenance, Risk, ThreadSummary } from "../shapes.ts";
import { Schedule } from "./schedules.ts";

const opt = Schema.optionalKey;

export const Approval = Schema.Struct({
  by: ActorRef,
  at: Schema.String,
  revision: described(Schema.Finite, "The root's revision it approves"),
});

export const Task = Schema.Struct({
  id: described(Schema.String, "The task's root message id"),
  channel: Schema.String,
  state: described(Schema.String, "waiting, ready, claimed, blocked, completed, failed or canceled"),
  owner: ActorRef,
  assignee: opt(ActorRef),
  holder: opt(ActorRef),
  leaseUntil: opt(Schema.String),
  leaseSecondsLeft: opt(Schema.Finite),
  result: opt(Schema.String),
  reason: opt(Schema.String),
  blockKind: opt(Schema.String),
  needs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: described(Schema.String, "The task's state, or `hidden` for a task in a channel you can't read"),
    }),
  ),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  message: Message,
  provenance: Provenance,
  executionEligible: described(
    Schema.Boolean,
    "Whether the root's provenance lets the task be executed; independent of `state`. An ineligible task can't be claimed.",
  ),
  blockedBy: opt(
    Schema.Array(
      described(
        Schema.String,
        "Why it isn't eligible: `external-untrusted` for a root from GitHub that isn't trusted; where a risk policy enforces, `risk` for a root scored as a likely prompt injection and `risk-pending` for one not scored yet (pending, failed or skipped); `unapproved` where the channel's approval policy requires an approval it doesn't have. A valid `approval` clears `risk`, `unapproved`, and `risk-pending` for a failed or skipped score; never `external-untrusted` or a pending score",
      ),
    ),
  ),
  risk: opt(Risk),
  promotedFrom: opt(
    described(Schema.String, "For a task made with `tasks.promote`: the synced thread it was promoted from (also the label `board.promoted_from`)"),
  ),
  approvalRequired: described(
    Schema.Boolean,
    "Whether a member must approve it before it's executed, whether or not it has been: an untrusted root (which approval can't clear), a root an enforced risk policy scored high or couldn't score, or a channel approval policy of `all` (or `agent-created` for a task a profile owns). `approval` says whether it has been.",
  ),
  approval: Schema.NullOr(Approval),
});
export type Task = typeof Task.Type;

export const Claim = Schema.Struct({
  task: Task,
  claim: described(Schema.String, "Pass to renew, release, complete, fail and block. Keep it until you settle the task."),
  leaseUntil: Schema.String,
});

export const ClaimResult = Schema.Struct({
  claimed: Schema.Boolean,
  claim: opt(Claim),
  reason: opt(described(Schema.String, "`nothing_ready` or `timeout` when nothing was claimed")),
});

export const ReadResult = Schema.Struct({
  kind: described(Schema.String, "`channel` for a channel or subtree, `thread` for a message id"),
  threads: opt(Schema.Array(ThreadSummary)),
  messages: opt(Schema.Array(Message)),
  task: opt(Task),
  schedules: opt(Schema.Array(Schedule)),
  cursor: Schema.String,
});

export const Overview = Schema.Struct({
  me: Actor,
  channels: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      threads: Schema.Finite,
      lastActivityAt: opt(Schema.String),
      private: opt(Schema.Boolean),
    }),
  ),
  unread: Schema.Finite,
  tasks: Schema.Record(Schema.String, Schema.Finite),
  canManageBoard: opt(Schema.Boolean),
  isOwner: opt(Schema.Boolean),
});
