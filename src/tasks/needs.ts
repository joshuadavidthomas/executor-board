/** Prerequisites: what a task waits for, and readying the tasks a completion frees. */
import { Effect } from "effect";
import { loadAccess, requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";
import type { Actor } from "../identity.ts";
import { deliverTask } from "../inbox/deliver.ts";
import { getTask, incompleteNeeds, TASK_COLUMNS, transition, type TaskRow } from "./rows.ts";

/** Whether `from` already waits, directly or not, for `target`. */
const dependsOn = (db: Db, from: string, target: string) =>
  Effect.map(
    db.first(
      `WITH RECURSIVE up(id) AS (
         SELECT needs_id FROM task_needs WHERE task_id = ?
         UNION SELECT n.needs_id FROM task_needs n JOIN up ON n.task_id = up.id)
       SELECT 1 FROM up WHERE id = ? LIMIT 1`,
      from,
      target,
    ),
    (row) => row !== undefined,
  );

/** Replace what a task waits for. A prerequisite is any task the actor can read. */
export const setNeeds = (db: Db, actor: Actor, taskId: string, needs: readonly string[]): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    yield* db.run("DELETE FROM task_needs WHERE task_id = ?", taskId);
    const access = yield* loadAccess(db, actor);
    for (const raw of needs) {
      const needed = yield* getTask(db, raw);
      yield* requireAccess(db, actor, needed.channel, "read", access);
      if (needed.id === taskId) return yield* boardError("invalid_needs", "A task can't wait for itself.");
      if (yield* dependsOn(db, needed.id, taskId)) {
        return yield* boardError("invalid_needs", `${needed.id} already waits for ${taskId}; that would be a cycle.`);
      }
      yield* db.run("INSERT OR IGNORE INTO task_needs (task_id, needs_id) VALUES (?, ?)", taskId, needed.id);
    }
  });

/** Completing a task readies the tasks that waited only for it. */
export const readyDependents = (db: Db, completedId: string, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const waiting = yield* db.all<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE state = 'waiting'
       AND id IN (SELECT task_id FROM task_needs WHERE needs_id = ?)`,
      completedId,
    );
    for (const task of waiting) {
      if ((yield* incompleteNeeds(db, task.id)) > 0) continue;
      yield* transition(db, task, "ready", {}, actor, now, { after: completedId });
      yield* deliverTask(db, task, "ready", actor, now);
    }
  });
