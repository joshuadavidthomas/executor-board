/**
 * Running one action on a task, in one transaction as the caller: as the
 * holder of its claim, or as its owner (or a manager of its channel).
 */
import { Effect } from "effect";
import { transactAs, type WriteAs } from "../acting.ts";
import type { Db } from "../db.ts";
import { boardError, pure, type BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import type { Task } from "../shapes/tasks.ts";
import { requireClaim, type ClaimAction } from "./claim.ts";
import { taskOut } from "./out.ts";
import { CLAIM_CLEARED, expireLeases, getTask, requireOwner, transition, type Patch, type TaskRow } from "./rows.ts";
import { readyDependents } from "./needs.ts";
import { requireTransition, type TaskAction } from "./state.ts";

export type OwnerAction = "hold" | "unblock" | "reopen" | "cancel" | "assign" | "needs";

/** One allowed action on a task: `move` makes its transition, with the rest of the row's changes. */
export type Step = {
  actor: Actor;
  task: TaskRow;
  now: number;
  move: (patch: Patch, payload?: Record<string, unknown>) => Effect.Effect<TaskRow>;
};

type Work = (step: Step) => Effect.Effect<TaskRow, BoardError>;

/** Run `work` for `action`, already allowed, and return the task as the actor sees it. */
const step = (db: Db, actor: Actor, task: TaskRow, action: TaskAction, now: number, work: Work) =>
  Effect.gen(function* () {
    const move = (patch: Patch, payload?: Record<string, unknown>) => transition(db, task, action, patch, actor, now, payload);
    return yield* taskOut(db, yield* work({ actor, task, now, move }), actor, now);
  });

type TaskInput = WriteAs & { id: string };

/** Run `work` for `action` on a task you hold, inside one transaction. */
export const withClaim = (db: Db, action: ClaimAction, input: TaskInput & { claim: string }, work: Work): Effect.Effect<Task, BoardError> =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const task = yield* getTask(db, input.id);
      yield* requireClaim(db, action, actor, task, input.claim, now);
      return yield* step(db, actor, task, action, now, work);
    }),
  );

/** Run `work` on a task as the caller, in one transaction, after recording lapsed leases. */
export const onTask = <A>(
  db: Db,
  input: TaskInput,
  work: (actor: Actor, task: TaskRow, now: number) => Effect.Effect<A, BoardError>,
): Effect.Effect<A, BoardError> =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      yield* expireLeases(db, now);
      return yield* work(actor, yield* getTask(db, input.id), now);
    }),
  );

/** Run `work` for `action` on a task you own or manage, inside one transaction. */
export const asOwner = (db: Db, action: OwnerAction, input: TaskInput, work: Work): Effect.Effect<Task, BoardError> =>
  onTask(db, input, (actor, task, now) =>
    Effect.gen(function* () {
      yield* requireOwner(db, actor, task);
      // A task whose root was deleted stays canceled.
      if ((yield* getMessageRow(db, task.id)).deleted_at !== null) {
        return yield* boardError("message_deleted", `${task.id} was deleted, so its task can't change.`);
      }
      yield* pure(() => requireTransition(action, task, now));
      return yield* step(db, actor, task, action, now, work);
    }),
  );

/** End the task with a reason, which the change logs too; any claim on it ends. */
export const endWith = ({ move }: Step, reason: string) => move({ ...CLAIM_CLEARED, reason }, { reason });

/** Complete the task with its result; tasks that waited only for it become ready. */
export const completeWith = (db: Db, { actor, now, move }: Step, result: string | undefined) =>
  Effect.gen(function* () {
    const done = yield* move({ ...CLAIM_CLEARED, result: result ?? null }, result ? { result } : {});
    yield* readyDependents(db, done.id, actor, now);
    return done;
  });
