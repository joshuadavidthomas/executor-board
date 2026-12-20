// A task's state machine: the lease rule that turns a lapsed claim back into
// `ready`, and the table of which actions may move a task from which states.
import { boardError } from "../errors.ts";

export type TaskState = "waiting" | "ready" | "claimed" | "blocked" | "completed" | "failed" | "canceled";

const FINISHED: ReadonlySet<string> = new Set<TaskState>(["completed", "failed", "canceled"]);

type Leased = { state: string | null; lease_until: number | null };

// ---------------------------------------------------------------------------
// Lease expiry. A claimed task whose lease ran out counts as ready, whether or
// not the sweep has recorded it yet.

/** True when a claim's lease ran out before `now`. */
export function leaseLapsed(task: Leased, now: number): boolean {
  return task.state === "claimed" && (task.lease_until ?? 0) < now;
}

/** A task's state with a lapsed claim read as ready. */
export function effectiveState<S extends string | null>(task: { state: S; lease_until: number | null }, now: number): S | "ready" {
  return leaseLapsed(task, now) ? "ready" : task.state;
}

/**
 * SQL true when the task row `alias` holds a lapsed claim. `now` is an SQL
 * expression, `?` for a bound time: callers bind the `now` they read from
 * Effect's Clock, so a test that moves the clock moves lease expiry too.
 */
export function leaseLapsedSql(alias: string, now: string): string {
  return `(${alias}.state = 'claimed' AND ${alias}.lease_until < ${now})`;
}

/** SQL for the task row `alias`'s state with a lapsed claim read as ready. */
export function effectiveStateSql(alias: string, now: string): string {
  return `(CASE WHEN ${leaseLapsedSql(alias, now)} THEN 'ready' ELSE ${alias}.state END)`;
}

// ---------------------------------------------------------------------------
// Transitions. `from` lists the effective states an action may start in.
// `to` is a fixed state, or:
//   resume              waiting while a prerequisite hasn't completed, else ready
//   resumeUnlessBlocked blocked stays blocked, else resume
//   same                the state the task is in
// `deny` gives the error code and message when the task is in another state.
// Actions without `deny` are the board's own, and their callers pick the
// tasks they apply to.

export type Target = TaskState | "resume" | "resumeUnlessBlocked" | "same";

type Task = { id: string; state: string };
type Deny = (task: Task, state: string) => [code: string, message: string];

export type Rule = { from: readonly TaskState[]; to: Target; event: string; deny?: Deny };

const OPEN = ["waiting", "ready", "claimed", "blocked"] as const satisfies readonly TaskState[];

/** The error for a claim that is over: lapsed, released, held, canceled or claimed again. */
export const claimLost = (task: Task): [code: string, message: string] => [
  "claim_lost",
  `That claim on ${task.id} is over (its lease ran out, or the task was released, held, canceled or claimed again). Nothing changed.`,
];
const finished: Deny = (task) => ["task_finished", `${task.id} is ${task.state}.`];

export const TRANSITIONS = {
  // The board's own moves.
  create: { from: ["ready"], to: "resume", event: "task.created" },
  ready: { from: ["waiting"], to: "ready", event: "task.ready" },
  expire: { from: ["claimed"], to: "ready", event: "task.expired" },
  rootDeleted: { from: [...OPEN, "failed"], to: "canceled", event: "task.canceled" },
  rootEdited: { from: OPEN, to: "blocked", event: "task.blocked" },

  // A worker's, with its claim.
  claim: {
    from: ["ready"],
    to: "claimed",
    event: "task.claimed",
    deny: (task, state) => [
      state === "claimed" ? "task_claimed" : state === "waiting" ? "task_waiting" : "task_not_ready",
      `${task.id} is ${state}.`,
    ],
  },
  renew: { from: ["claimed"], to: "claimed", event: "task.renewed", deny: claimLost },
  release: { from: ["claimed"], to: "ready", event: "task.released", deny: claimLost },
  complete: { from: ["claimed"], to: "completed", event: "task.completed", deny: claimLost },
  fail: { from: ["claimed"], to: "failed", event: "task.failed", deny: claimLost },
  block: { from: ["claimed"], to: "blocked", event: "task.blocked", deny: claimLost },

  // An owner's, or a manager's.
  hold: {
    from: ["ready", "waiting"],
    to: "blocked",
    event: "task.blocked",
    deny: (task, state) => ["task_not_blockable", `${task.id} is ${state}; only the worker holding it can block it now.`],
  },
  unblock: {
    from: ["blocked"],
    to: "resume",
    event: "task.unblocked",
    deny: (task) => ["task_not_blocked", `${task.id} is ${task.state}.`],
  },
  reopen: {
    from: ["failed", "canceled"],
    to: "resume",
    event: "task.reopened",
    deny: (task) => ["task_not_reopenable", `${task.id} is ${task.state}; only failed or canceled tasks reopen.`],
  },
  cancel: { from: OPEN, to: "canceled", event: "task.canceled", deny: finished },
  assign: { from: OPEN, to: "same", event: "task.assigned", deny: finished },
  needs: {
    from: ["waiting", "ready", "blocked"],
    to: "resumeUnlessBlocked",
    event: "task.needs_changed",
    deny: (task, state) =>
      FINISHED.has(task.state)
        ? finished(task, state)
        : ["task_claimed", `${task.id} is held; change its prerequisites once no one holds it.`],
  },
} as const satisfies Record<string, Rule>;

export type TaskAction = keyof typeof TRANSITIONS;
/** Actions a caller asks for, which fail with an error when the task can't take them. */
export type RequestedAction = { [A in TaskAction]: (typeof TRANSITIONS)[A] extends { deny: Deny } ? A : never }[TaskAction];

/** True when `action` may start from the task's effective state at `now`. */
export function permits(action: TaskAction, task: Task & Leased, now: number): boolean {
  return (TRANSITIONS[action].from as readonly string[]).includes(effectiveState(task, now) ?? "");
}

/** Throw the action's BoardError unless it may start from the task's effective state at `now`. */
export function requireTransition(action: RequestedAction, task: Task & Leased, now: number): void {
  if (permits(action, task, now)) return;
  const [code, message] = TRANSITIONS[action].deny(task, effectiveState(task, now));
  throw boardError(code, message);
}

/** The state `action` moves the task to; `resume` is computed only when the target needs it. */
export function targetState(action: TaskAction, current: string, resume: () => TaskState): string {
  const to: Target = TRANSITIONS[action].to;
  if (to === "same") return current;
  if (to === "resume") return resume();
  if (to === "resumeUnlessBlocked") return current === "blocked" ? "blocked" : resume();
  return to;
}
