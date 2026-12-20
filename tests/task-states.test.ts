// The task state machine: the lease rule in TypeScript and SQL, and the
// transition table's errors, as tables and through the tools. From
// legacy/tests test-e-states.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb } from "../src/db.ts";
import {
  effectiveState,
  effectiveStateSql,
  leaseLapsed,
  permits,
  requireTransition,
  targetState,
  TRANSITIONS,
  type RequestedAction,
  type TaskState,
} from "../src/tasks/state.ts";
import { codeOf, crew, makeBoard } from "./harness.ts";

const STATES: TaskState[] = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"];
const NOW = 1_000_000;
const live = (state: string) => ({ id: "msg_t", state, lease_until: state === "claimed" ? NOW + 1 : null });

it("leases lapse after their end, and a lapsed claim reads as ready", () => {
  expect(leaseLapsed({ state: "claimed", lease_until: NOW - 1 }, NOW)).toBe(true);
  expect(leaseLapsed({ state: "claimed", lease_until: NOW }, NOW)).toBe(false);
  expect(leaseLapsed({ state: "claimed", lease_until: null }, NOW)).toBe(true);
  expect(leaseLapsed({ state: "blocked", lease_until: NOW - 1 }, NOW)).toBe(false);
  expect(effectiveState({ state: "claimed", lease_until: NOW - 1 }, NOW)).toBe("ready");
  expect(effectiveState({ state: "claimed", lease_until: NOW + 1 }, NOW)).toBe("claimed");
});

it.effect("SQL and TypeScript agree on every lease, with now bound", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const db = makeDb(board.sql);
    const rows: [string, string, number | null][] = [
      ["a", "claimed", NOW - 1],
      ["b", "claimed", NOW],
      ["c", "claimed", NOW + 1],
      ["d", "ready", NOW - 1],
      ["e", "blocked", null],
    ];
    for (const [id, state, lease] of rows) {
      yield* db.run("INSERT INTO tasks (id, channel, owner, state, lease_until, created_at, updated_at) VALUES (?, 'w', 'o', ?, ?, 0, 0)", id, state, lease);
    }
    const out = yield* db.all<{ id: string; s: string }>(`SELECT id, ${effectiveStateSql("t", "?")} AS s FROM tasks t ORDER BY id`, NOW);
    expect(out.map((r) => r.s)).toEqual(rows.map(([, state, lease_until]) => effectiveState({ state, lease_until }, NOW)));
  }).pipe(Effect.scoped),
);

it("each action fails from every state it can't start in, with its code", () => {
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
    } catch (e) {
      return (e as { code: string }).code;
    }
  };
  for (const action of Object.keys(expected) as RequestedAction[]) {
    const from = TRANSITIONS[action].from as readonly string[];
    for (const s of STATES) expect([action, s, errorOf(action, live(s))]).toEqual([action, s, from.includes(s) ? null : expected[action](s)]);
  }
  const lapsed = { id: "msg_t", state: "claimed", lease_until: NOW - 1 };
  expect(permits("claim", lapsed, NOW)).toBe(true);
  expect(errorOf("renew", lapsed)).toBe("claim_lost");
  expect(permits("hold", lapsed, NOW)).toBe(true);
  expect(targetState("unblock", "blocked", () => "waiting")).toBe("waiting");
  expect(targetState("needs", "blocked", () => "ready")).toBe("blocked");
  expect(targetState("assign", "claimed", () => "ready")).toBe("claimed");
  expect([TRANSITIONS.hold.event, TRANSITIONS.expire.event]).toEqual(["task.blocked", "task.expired"]);
});

it.effect("the tools refuse moves the state doesn't allow, with their messages", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada } = yield* crew(board, "ada");
    yield* ada("channels.create", { path: "work" });
    const t = yield* ada("tasks.create", { channel: "work", text: "do it" });
    expect(yield* ada("tasks.reopen", { id: t.id })).toMatchObject({
      code: "task_not_reopenable",
      message: `${t.id} is ready; only failed or canceled tasks reopen.`,
    });
    expect(yield* ada("tasks.unblock", { id: t.id })).toMatchObject({ code: "task_not_blocked", message: `${t.id} is ready.` });
    const c = yield* ada("tasks.claim", { id: t.id });
    expect(yield* ada("tasks.claim", { id: t.id })).toMatchObject({ code: "task_claimed", message: `${t.id} is claimed.` });
    expect(yield* ada("tasks.block", { id: t.id, reason: "wait" })).toMatchObject({
      code: "task_not_blockable",
      message: `${t.id} is claimed; only the worker holding it can block it now.`,
    });
    expect(yield* ada("tasks.needs", { id: t.id, needs: [] })).toMatchObject({
      code: "task_claimed",
      message: `${t.id} is held; change its prerequisites once no one holds it.`,
    });
    expect(codeOf(yield* ada("tasks.renew", { id: t.id, claim: "clm_other" }))).toBe("claim_lost");
    yield* ada("tasks.complete", { id: t.id, claim: c.claim.claim });
    expect(yield* ada("tasks.cancel", { id: t.id, reason: "late" })).toMatchObject({ code: "task_finished", message: `${t.id} is completed.` });
    expect(codeOf(yield* ada("tasks.renew", { id: t.id, claim: c.claim.claim }))).toBe("claim_lost");
  }).pipe(Effect.scoped),
);
