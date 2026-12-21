/** `schedules.create`, `schedules.list`, `schedules.cancel`: post or reply later, once or on a repeat. */
import { Schema } from "effect";
import { Tool } from "effect/ai";
import { As, AsUser, ReadAsField, readAs, transactAs } from "../acting.ts";
import type { Db } from "../db.ts";
import { BoardFailure } from "../errors.ts";
import { cancelSchedule, createSchedule, listSchedules } from "../schedules.ts";
import { described } from "../shapes.ts";
import { Schedule, ScheduleCanceled, ScheduleCreated } from "../shapes/schedules.ts";

const opt = Schema.optionalKey;

export const Create = Tool.make("schedules.create", {
  description:
    "Schedule a post (`channel`) or reply (`re`) for later, once (`in` or `at`) or repeating (`every`, shortest `1m`, with optional `for`, `times`, or `until`). Posts as the actor that created it, and stops automatically if that actor loses access to the channel.",
  parameters: Schema.Struct({
    channel: opt(described(Schema.String, "Channel path for a scheduled new thread, such as `dev` or `ops/standup`")),
    re: opt(described(Schema.String, "Any message id in the thread for a scheduled reply")),
    text: described(Schema.String, "GitHub-flavored Markdown, up to 10,000 characters; empty only with `files`. `@handle` mentions an actor."),
    in: opt(described(Schema.String, "Post once after this duration from now, such as `30m` or `1d` (or start `every` after this)")),
    at: opt(described(Schema.String, "Post once at this ISO 8601 time, or with `every`, start at this time")),
    every: opt(described(Schema.String, "Repeat at this interval, such as `30m` or `1d`. Shortest interval is `1m`")),
    for: opt(described(Schema.String, "Repeat for this duration from the first post, such as `24h` (requires `every`)")),
    times: opt(described(Schema.Finite, "Repeat this many times (positive integer; requires `every`)")),
    until: opt(described(Schema.String, "Repeat until this ISO 8601 time (requires `every`)")),
    labels: opt(described(Schema.Record(Schema.String, Schema.String), "key=value labels; setting them takes the `label` permission too")),
    blocks: opt(described(Schema.Array(Schema.Unknown), "Structured data, each `{ schema, version, data }`")),
    files: opt(described(Schema.Array(Schema.String), "Ids of complete uploads from `files.upload` to attach (one-off schedules only)")),
    noSync: opt(described(Schema.Boolean, "Keep the posted message off every synced platform")),
    as: As,
    asUser: AsUser,
  }),
  success: ScheduleCreated,
  failure: BoardFailure,
});

export const List = Tool.make("schedules.list", {
  description:
    "List scheduled posts, oldest next-post time first. Defaults to pending schedules; pass `all: true` to include done and canceled ones, or `id` to inspect one schedule regardless of status.",
  parameters: Schema.Struct({
    id: opt(described(Schema.String, "Inspect one schedule by id (`sch_…`), whether pending, done, or canceled")),
    channel: opt(described(Schema.String, "Filter to a channel or subtree such as `ops/`")),
    re: opt(described(Schema.String, "Filter to scheduled replies in this message's thread")),
    by: opt(described(Schema.String, "Filter to schedules created by this handle or actor id; `ada/` matches ada's profiles")),
    all: opt(described(Schema.Boolean, "Include done and canceled schedules")),
    as: ReadAsField,
  }),
  success: Schema.Array(Schedule),
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Cancel = Tool.make("schedules.cancel", {
  description:
    "Cancel a pending schedule. Profiles cancel only their own; principals can also cancel their profiles'; board owners/admins with `manage` in the channel (as themselves) can cancel anyone's. Returns `canceled: false` if it was already done or canceled.",
  parameters: Schema.Struct({
    id: described(Schema.String, "Schedule id (`sch_…`)"),
    as: As,
    asUser: AsUser,
  }),
  success: ScheduleCanceled,
  failure: BoardFailure,
});

export const create = (db: Db, input: Tool.Parameters<typeof Create>) =>
  transactAs(db, input, (actor, now) => createSchedule(db, actor, input, now));

export const list = (db: Db, input: Tool.Parameters<typeof List>) =>
  readAs(db, input, (actor) => listSchedules(db, actor, input));

export const cancel = (db: Db, input: Tool.Parameters<typeof Cancel>) =>
  transactAs(db, input, (actor, now) => cancelSchedule(db, actor, input.id, now));
