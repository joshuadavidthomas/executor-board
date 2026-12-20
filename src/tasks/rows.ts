/**
 * Task rows and the one writer of task state, `transition`. Everything here
 * runs inside the caller's transaction, with the `now` it read from Effect's
 * Clock, so lease expiry follows a test's clock.
 */
import { Effect } from "effect";
import { can, loadAccess, readableClause } from "../access.ts";
import type { Db } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import { BOARD_ACTOR, canModify, type Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import { effectiveStateSql, leaseLapsedSql, targetState, TRANSITIONS, type TaskAction, type TaskState } from "./state.ts";

export type TaskRow = {
  id: string;
  channel: string;
  owner: string;
  assignee: string | null;
  state: string;
  holder: string | null;
  claim_id: string | null;
  lease_until: number | null;
  result: string | null;
  reason: string | null;
  block_kind: string | null;
  created_at: number;
  updated_at: number;
};

export const TASK_COLUMNS =
  "id, channel, owner, assignee, state, holder, claim_id, lease_until, result, reason, block_kind, created_at, updated_at";

/** Over the alias `t`, with now bound as `?`. */
export const EFFECTIVE_STATE = effectiveStateSql("t", "?");

export const CLAIM_CLEARED = { holder: null, claim_id: null, lease_until: null } as const;

export const taskRow = (db: Db, id: string) => db.first<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);

/** The task whose thread holds this message, if it is one. */
export const findTask = (db: Db, id: string): Effect.Effect<TaskRow | undefined, BoardError> =>
  Effect.flatMap(getMessageRow(db, id), (row) => taskRow(db, row.re ?? row.id));

export const getTask = (db: Db, id: string): Effect.Effect<TaskRow, BoardError> =>
  Effect.flatMap(findTask(db, id), (task) =>
    task ? Effect.succeed(task) : Effect.fail(boardError("not_a_task", `${id} is not in a task's thread. Make one with tasks.create.`)),
  );

/** Count tasks by effective state; a lapsed claim counts as ready. */
export const taskCounts = (db: Db, hidden: string[], now: number) =>
  Effect.gen(function* () {
    const readable = readableClause("t.channel", hidden);
    const rows = yield* db.all<{ state: string; n: number }>(
      `SELECT ${EFFECTIVE_STATE} AS state, COUNT(*) AS n FROM tasks t WHERE ${readable.sql} GROUP BY 1`,
      now,
      ...readable.bindings,
    );
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.state] = (counts[r.state] ?? 0) + r.n;
    return counts;
  });

export const incompleteNeeds = (db: Db, id: string) =>
  Effect.map(
    db.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_needs n LEFT JOIN tasks t ON t.id = n.needs_id
       WHERE n.task_id = ? AND (t.state IS NULL OR t.state != 'completed')`,
      id,
    ),
    (r) => r.n,
  );

/** Back to ready, or waiting while a prerequisite hasn't completed. */
const resumeState = (db: Db, task: TaskRow): Effect.Effect<TaskState> =>
  Effect.map(incompleteNeeds(db, task.id), (n) => (n > 0 ? "waiting" : "ready"));

/** Keep the root's board.task label in step; a deleted root keeps no labels. */
const setStateLabel = (db: Db, id: string, state: string) =>
  db.run(
    `INSERT INTO labels (message_id, key, value)
     SELECT ?, 'board.task', ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ? AND deleted_at IS NULL)
     ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value`,
    id,
    state,
    id,
  );

export type Patch = Partial<Omit<TaskRow, "state">>;

/**
 * Move a task by `action` to the state its transition names, keep its
 * board.task label in step, and log the change. The only writer of task state;
 * callers check the action is allowed first (see `requireTransition`).
 */
export const transition = (
  db: Db,
  task: TaskRow,
  action: TaskAction,
  patch: Patch,
  actor: Actor,
  now: number,
  payload: Record<string, unknown> = {},
): Effect.Effect<TaskRow> =>
  Effect.gen(function* () {
    const type = TRANSITIONS[action].event;
    const resumes = TRANSITIONS[action].to === "resume" || TRANSITIONS[action].to === "resumeUnlessBlocked";
    const resume = resumes ? yield* resumeState(db, task) : "ready";
    const state = targetState(action, task.state, () => resume);
    const next: TaskRow = { ...task, ...patch, state, updated_at: now };
    yield* db.run(
      `UPDATE tasks SET assignee = ?, state = ?, holder = ?, claim_id = ?, lease_until = ?, result = ?, reason = ?,
         block_kind = ?, updated_at = ? WHERE id = ?`,
      next.assignee,
      next.state,
      next.holder,
      next.claim_id,
      next.lease_until,
      next.result,
      next.reason,
      next.block_kind,
      next.updated_at,
      next.id,
    );
    yield* setStateLabel(db, next.id, next.state);
    const from = task.state !== next.state && type !== "task.created" ? { from: task.state } : {};
    yield* appendEvent(
      db,
      {
        type,
        actor,
        channel: next.channel,
        messageId: next.id,
        threadId: next.id,
        // `from` lets a `board.task=…` filter match the state a task left.
        payload: { state: next.state, ...from, ...payload },
        // A renewed lease is bookkeeping, not activity in the thread.
        bump: type !== "task.renewed",
      },
      now,
    );
    return next;
  });

/** Record one lapsed claim as ready. */
export const expire = (db: Db, task: TaskRow, now: number) =>
  transition(db, task, "expire", CLAIM_CLEARED, BOARD_ACTOR, now, { holder: task.holder });

/** Record lapsed leases as ready again. Returns how many lapsed. */
export const expireLeases = (db: Db, now: number) =>
  Effect.gen(function* () {
    const lapsed = yield* db.all<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE ${leaseLapsedSql("tasks", "?")}`, now);
    for (const task of lapsed) yield* expire(db, task, now);
    return lapsed.length;
  });

/** A task's owner manages it, and so does anyone with `manage` in its channel. */
export const requireOwner = (db: Db, actor: Actor, task: TaskRow): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    if (canModify(actor, task.owner) || can(yield* loadAccess(db, actor), task.channel, "manage")) return;
    return yield* boardError(
      "task_not_owned",
      `Only the task's owner (${task.owner}), its principal, or someone with manage in #${task.channel} can do that.`,
    );
  });
