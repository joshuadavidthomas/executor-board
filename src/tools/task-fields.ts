/** Fields the task tools share. */
import { Schema } from "effect";
import { As, AsUser } from "../acting.ts";
import { described } from "../shapes.ts";

const opt = Schema.optionalKey;

export const TaskId = described(Schema.String, "The task's id (its root message id), or any message id in its thread");
export const ClaimToken = described(Schema.String, "The `claim` token that `tasks.claim` returned");
export const Needs = opt(Schema.Array(described(Schema.String, "A task id that must complete first, in a channel you can read")));
export const TaskFiles = opt(Schema.Array(described(Schema.String, "Ids of complete uploads from `files.upload` to attach")));
export const TaskNoSync = opt(described(Schema.Boolean, "Keep the task's thread off every synced platform"));
export const For = opt(
  described(Schema.String, "Keep the task for one of your profiles, such as `deployer`; only that profile can claim it"),
);
export const Labels = opt(
  described(
    Schema.Record(Schema.String, Schema.String),
    "Route work: a worker can claim only tasks with given labels. Takes the `label` permission.",
  ),
);
export const LabelFilters = opt(Schema.Array(described(Schema.String, "`key`, `key=value` or `key=a|b`")));
export const WriteAsFields = { as: As, asUser: AsUser };
/** What a new task thread takes beyond its place, text and labels. */
export const NewTaskFields = { needs: Needs, for: For, noSync: TaskNoSync, idempotencyKey: opt(Schema.String), ...WriteAsFields };
