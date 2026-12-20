/** A worker's steps on a task it claimed: renew, release, complete, fail, block. */
import { Schema } from "effect";
import { Tool } from "effect/ai";
import type { Db } from "../db.ts";
import { BoardFailure } from "../errors.ts";
import { described } from "../shapes.ts";
import { Task } from "../shapes/tasks.ts";
import { leaseMs } from "../tasks/claim.ts";
import { CLAIM_CLEARED } from "../tasks/rows.ts";
import { asOwner, completeWith, endWith, withClaim, type Step } from "../tasks/steps.ts";
import { ClaimToken, TaskId, WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;

const claimTool = <N extends string, F extends Schema.Struct.Fields>(name: N, description: string, fields: F) =>
  Tool.make(name, {
    description,
    parameters: Schema.Struct({ id: TaskId, claim: ClaimToken, ...fields, ...WriteAsFields }),
    success: Task,
    failure: BoardFailure,
  });

export const Renew = claimTool("tasks.renew", "Extend your claim's lease from now, while you keep working.", {
  lease: opt(Schema.Finite),
});
export const Release = claimTool("tasks.release", "Give a task you claimed back to the queue, unfinished.", {});
export const Complete = claimTool(
  "tasks.complete",
  "Finish a task you claimed, with its result. Tasks that waited only for it become ready.",
  { result: opt(Schema.String) },
);
export const Fail = claimTool("tasks.fail", "Give up on a task you claimed, with the reason. Its owner can reopen it.", {
  reason: Schema.String,
});

export const Block = Tool.make("tasks.block", {
  description:
    "Hold a task for a person, such as for approval or input. A worker blocks with its `claim` (which ends the claim); the owner, or anyone with `manage` in its channel, can block an unclaimed task.",
  parameters: Schema.Struct({
    id: TaskId,
    reason: described(Schema.String, "What the person needs to answer, such as `approve the prod deploy?`"),
    kind: opt(described(Schema.String, "What the hold is for, in your words, such as `awaiting_approval`")),
    claim: opt(ClaimToken),
    ...WriteAsFields,
  }),
  success: Task,
  failure: BoardFailure,
});

export const renew = (db: Db, input: Tool.Parameters<typeof Renew>) =>
  withClaim(db, "renew", input, ({ move, now }) => move({ lease_until: now + leaseMs(input.lease) }));

export const release = (db: Db, input: Tool.Parameters<typeof Release>) => withClaim(db, "release", input, ({ move }) => move(CLAIM_CLEARED));

export const complete = (db: Db, input: Tool.Parameters<typeof Complete>) =>
  withClaim(db, "complete", input, (step) => completeWith(db, step, input.result));

export const fail = (db: Db, input: Tool.Parameters<typeof Fail>) => withClaim(db, "fail", input, (step) => endWith(step, input.reason));

/** A worker blocks with its claim; an owner holds a task no one claimed. */
export const block = (db: Db, input: Tool.Parameters<typeof Block>) => {
  const hold = ({ move }: Step) =>
    move(
      { ...CLAIM_CLEARED, reason: input.reason, block_kind: input.kind ?? null },
      { reason: input.reason, ...(input.kind ? { kind: input.kind } : {}) },
    );
  return input.claim ? withClaim(db, "block", { ...input, claim: input.claim }, hold) : asOwner(db, "hold", input, hold);
};

