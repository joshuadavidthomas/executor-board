/** An owner's (or a manager's) steps on a task: unblock, reopen, cancel, assign, needs. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError } from "../errors.ts";
import { deliverTask } from "../inbox/deliver.ts";
import { described } from "../shapes.ts";
import { Task } from "../shapes/tasks.ts";
import { profileOf } from "../tasks/create.ts";
import { setNeeds } from "../tasks/needs.ts";
import { asOwner, endWith } from "../tasks/steps.ts";
import { TaskId, WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;

const ownerTool = <N extends string, F extends Schema.Struct.Fields>(name: N, description: string, fields: F) =>
  Tool.make(name, {
    description,
    parameters: Schema.Struct({ id: TaskId, ...fields, ...WriteAsFields }),
    success: Task,
    failure: BoardFailure,
  });

export const Unblock = ownerTool(
  "tasks.unblock",
  "Lift a hold on a task you own (or one in a channel you manage), returning it to the queue. A reply alone doesn't unblock.",
  {},
);
export const Reopen = ownerTool(
  "tasks.reopen",
  "Make a failed or canceled task you own (or one in a channel you manage) ready to claim again.",
  {},
);
export const Cancel = ownerTool(
  "tasks.cancel",
  "Call off a task you own (or one in a channel you manage), with the reason. Ends any claim on it.",
  { reason: Schema.String },
);
export const Assign = ownerTool(
  "tasks.assign",
  "Keep a task for one of its owner's profiles (`to`), or return it to anyone who can claim it (`pool: true`). For the task's owner, or anyone with `manage` in its channel, with `task.assign` there.",
  { to: opt(described(Schema.String, "One of your profiles, such as `deployer`")), pool: opt(Schema.Boolean) },
);
export const Needs = ownerTool(
  "tasks.needs",
  "Replace what a task you own (or one in a channel you manage) waits for. Pass an empty list to remove every prerequisite.",
  { needs: Schema.Array(described(Schema.String, "A task id that must complete first")) },
);

export const unblock = (db: Db, input: Tool.Parameters<typeof Unblock>) =>
  asOwner(db, "unblock", input, ({ move }) => move({ reason: null, block_kind: null }));

export const reopen = (db: Db, input: Tool.Parameters<typeof Reopen>) =>
  asOwner(db, "reopen", input, ({ move }) => move({ reason: null, result: null }));

export const cancel = (db: Db, input: Tool.Parameters<typeof Cancel>) => asOwner(db, "cancel", input, (step) => endWith(step, input.reason));

export const assign = (db: Db, input: Tool.Parameters<typeof Assign>) =>
  asOwner(db, "assign", input, ({ actor, task, now, move }) =>
    Effect.gen(function* () {
      if (!input.pool === !input.to) return yield* boardError("invalid_input", "Give either `to` or `pool: true`.");
      yield* requireAccess(db, actor, task.channel, "task.assign");
      const assignee = input.to ? yield* profileOf(db, task.owner, input.to, now) : null;
      const assigned = yield* move({ assignee }, { assignee });
      if (assignee) yield* deliverTask(db, assigned, "assigned", actor, now);
      return assigned;
    }),
  );

export const needs = (db: Db, input: Tool.Parameters<typeof Needs>) =>
  asOwner(db, "needs", input, ({ actor, task, move }) =>
    Effect.gen(function* () {
      yield* setNeeds(db, actor, task.id, input.needs);
      return yield* move({}, { needs: [...input.needs] });
    }),
  );
