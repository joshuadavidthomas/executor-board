/** What `events` and `wait` return. */
import { Schema } from "effect";
import { ActorRef, described, Message, Provenance } from "../shapes.ts";

const opt = Schema.optionalKey;

export const Event = Schema.Struct({
  cursor: Schema.String,
  type: Schema.String,
  createdAt: Schema.String,
  actor: ActorRef,
  channel: opt(Schema.String),
  messageId: opt(Schema.String),
  threadId: opt(Schema.String),
  payload: Schema.Record(Schema.String, Schema.Unknown),
  message: opt(Message),
  provenance: Provenance,
});
export type Event = typeof Event.Type;

export const EventsResult = Schema.Struct({ events: Schema.Array(Event), cursor: Schema.String });

export const WaitResult = Schema.Struct({
  event: opt(Event),
  cursor: described(Schema.String, "Pass as `after` to wait for the next event"),
  timedOut: Schema.Boolean,
});
