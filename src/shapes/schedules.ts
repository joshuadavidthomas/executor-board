/** What `schedules.*` tools return, and pending schedules attached to `read`. */
import { Schema } from "effect";
import { ActorRef, described } from "../shapes.ts";

const opt = Schema.optionalKey;

export const Schedule = Schema.Struct({
  id: described(Schema.String, "Schedule id (`sch_…`)"),
  channel: Schema.String,
  re: opt(described(Schema.String, "Thread root message id for a scheduled reply")),
  replyTo: opt(described(Schema.String, "Specific message id answered, when replying to a reply")),
  by: ActorRef,
  text: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  blocks: Schema.Array(Schema.Unknown),
  files: Schema.Array(Schema.String),
  noSync: Schema.Boolean,
  status: described(Schema.String, "`pending`, `done`, or `canceled`"),
  nextAt: opt(described(Schema.String, "When the next post is scheduled (ISO 8601); omitted when done or canceled")),
  everyMs: opt(described(Schema.Finite, "Repeat interval in milliseconds for recurring schedules")),
  maxTimes: opt(described(Schema.Finite, "Maximum number of posts for a recurring schedule")),
  endAt: opt(described(Schema.String, "Stop repeating after this time (ISO 8601)")),
  sentCount: Schema.Finite,
  lastSentAt: opt(Schema.String),
  lastMessageId: opt(Schema.String),
  stopReason: opt(described(Schema.String, "Why the board stopped it: `access_revoked`, `thread_deleted`, or `file_unavailable`")),
  createdAt: Schema.String,
  canceledAt: opt(Schema.String),
  canceledBy: opt(ActorRef),
});
export type Schedule = typeof Schedule.Type;

export const ScheduleCreated = Schema.Struct({
  schedule: Schedule,
  warnings: Schema.Array(Schema.String),
});

export const ScheduleCanceled = Schema.Struct({
  schedule: Schedule,
  canceled: described(Schema.Boolean, "`false` when the schedule was already done or canceled"),
});
