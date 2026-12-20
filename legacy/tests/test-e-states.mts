// E. The task state machine: the lease rule in TypeScript and SQL, and the
// transition table's errors, checked as tables and through the tools.
import { DatabaseSync } from "node:sqlite";
import { NOW_MS_SQL } from "../src/board.ts";
import * as T from "../src/tasks.ts";
import * as Tools from "../src/tools.ts";
import { check, isErr, makeBoard, run, summary } from "./harness.mts";
import {
  effectiveState,
  effectiveStateSql,
  leaseLapsed,
  leaseLapsedSql,
  permits,
  requireTransition,
  targetState,
  TRANSITIONS,
  type RequestedAction,
  type TaskState,
} from "../src/task-state.ts";

const STATES: TaskState[] = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"];
const NOW = 1_000_000;
const live = (state: string) => ({ id: "msg_t", state, lease_until: state === "claimed" ? NOW + 1 : null });

console.log("1. lease expiry");
check("a claim whose lease ran out has lapsed", leaseLapsed({ state: "claimed", lease_until: NOW - 1 }, NOW));
check("a claim at its lease's end hasn't", !leaseLapsed({ state: "claimed", lease_until: NOW }, NOW));
check("a claim with no lease counts as lapsed", leaseLapsed({ state: "claimed", lease_until: null }, NOW));
check("only claims lapse", !leaseLapsed({ state: "blocked", lease_until: NOW - 1 }, NOW));
check("a lapsed claim reads as ready", effectiveState({ state: "claimed", lease_until: NOW - 1 }, NOW) === "ready");
check("a live claim reads as claimed", effectiveState({ state: "claimed", lease_until: NOW + 1 }, NOW) === "claimed");

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE tasks (id TEXT, state TEXT, lease_until INTEGER)");
const insert = db.prepare("INSERT INTO tasks VALUES (?, ?, ?)");
const rows: [string, string, number | null][] = [
  ["a", "claimed", NOW - 1],
  ["b", "claimed", NOW],
  ["c", "claimed", NOW + 1],
  ["d", "ready", NOW - 1],
  ["e", "blocked", null],
];
for (const r of rows) insert.run(...r);
const sqlStates = Object.fromEntries(
  (db.prepare(`SELECT id, ${effectiveStateSql("t", "?")} AS s FROM tasks t`).all(NOW) as any[]).map((r) => [r.id, r.s]),
);
check(
  "SQL and TypeScript agree on every row with a lease",
  rows.every(([id, state, lease_until]) => sqlStates[id] === effectiveState({ state, lease_until }, NOW)),
  sqlStates,
);
const clock = db.prepare(`SELECT id FROM tasks t WHERE ${leaseLapsedSql("t", NOW_MS_SQL)} ORDER BY id`).all() as any[];
check("with the SQL clock every past lease has lapsed", clock.map((r) => r.id).join() === "a,b,c", clock);

console.log("2. the transition table");
// The error each action gives from each state it can't start in.
const expected: Record<RequestedAction, (s: TaskState) => string> = {
  claim: (s) => (s === "claimed" ? "task_claimed" : s === "waiting" ? "task_waiting" : "task_not_ready"),
  renew: () => "claim_lost",
  release: () => "claim_lost",
  complete: () => "claim_lost",
  fail: () => "claim_lost",
  block: () => "claim_lost",
  hold: () => "task_not_blockable",
  unblock: () => "task_not_blocked",
  reopen: () => "task_not_reopenable",
  cancel: () => "task_finished",
  assign: () => "task_finished",
  needs: (s) => (s === "claimed" ? "task_claimed" : "task_finished"),
};
const errorOf = (action: RequestedAction, task: ReturnType<typeof live>) => {
  try {
    requireTransition(action, task, NOW);
    return null;
  } catch (e: any) {
    return e.code as string;
  }
};
for (const action of Object.keys(expected) as RequestedAction[]) {
  const from = TRANSITIONS[action].from as readonly string[];
  const wrong = STATES.filter((s) => !from.includes(s)).filter((s) => errorOf(action, live(s)) !== expected[action](s));
  const blocked = from.filter((s) => errorOf(action, live(s)) !== null);
  check(`${action}: every illegal state fails with its code, every legal one passes`, !wrong.length && !blocked.length, { wrong, blocked });
}
const lapsed = { id: "msg_t", state: "claimed", lease_until: NOW - 1 };
check("a lapsed claim can be claimed", permits("claim", lapsed, NOW));
check("a lapsed claim can't be renewed", errorOf("renew", lapsed) === "claim_lost");
check("a lapsed claim can be held by its owner", permits("hold", lapsed, NOW));
check("resume targets compute their state", targetState("unblock", "blocked", () => "waiting") === "waiting");
check("needs keeps a blocked task blocked", targetState("needs", "blocked", () => "ready") === "blocked");
check("assign keeps the state", targetState("assign", "claimed", () => "ready") === "claimed");
check("events name the action", TRANSITIONS.hold.event === "task.blocked" && TRANSITIONS.expire.event === "task.expired");

console.log("3. through the tools");
const board = makeBoard();
const ada = board.ctxFor("ada", "ada");
await run(Tools.createChannel, ada, { path: "work" });
const t = await run(T.create, ada, { channel: "work", text: "do it" });
const reopened = await run(T.reopen, ada, { id: t.id });
check("reopen on a ready task", reopened === `ERR task_not_reopenable: ${t.id} is ready; only failed or canceled tasks reopen.`, reopened);
const unblocked = await run(T.unblock, ada, { id: t.id });
check("unblock on a ready task", unblocked === `ERR task_not_blocked: ${t.id} is ready.`, unblocked);
const c = await run(T.claim, ada, { id: t.id });
const again = await run(T.claim, ada, { id: t.id });
check("claiming a claimed task", again === `ERR task_claimed: ${t.id} is claimed.`, again);
const held = await run(T.block, ada, { id: t.id, reason: "wait" });
check("an owner can't hold a claimed task", held === `ERR task_not_blockable: ${t.id} is claimed; only the worker holding it can block it now.`, held);
const needs = await run(T.needs, ada, { id: t.id, needs: [] });
check("prerequisites can't change while held", needs === `ERR task_claimed: ${t.id} is held; change its prerequisites once no one holds it.`, needs);
const wrongClaim = await run(T.renew, ada, { id: t.id, claim: "clm_other" });
check("a wrong claim token is lost", isErr(wrongClaim, "claim_lost"), wrongClaim);
await run(T.complete, ada, { id: t.id, claim: c.claim.claim });
const canceled = await run(T.cancel, ada, { id: t.id, reason: "late" });
check("canceling a completed task", canceled === `ERR task_finished: ${t.id} is completed.`, canceled);
const renewed = await run(T.renew, ada, { id: t.id, claim: c.claim.claim });
check("renewing a completed task's claim", isErr(renewed, "claim_lost"), renewed);

summary("test-e-states");
