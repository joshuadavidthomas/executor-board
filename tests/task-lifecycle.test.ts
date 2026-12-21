// A task's life: claims, leases on the test clock, waits, settling, and what
// editing or deleting its root does. From master's test-b-tasks-sync
// (sections 14 and 16) and test-d-gaps (sections 33 and 34); the GitHub
// sections are in sync-inbound.test.ts and sync-outbound.test.ts.
import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { makeDb } from "../src/db.ts";
import { prune, sweepLeases } from "../src/retention.ts";
import { codeOf, crew, makeBoard } from "./harness.ts";

const labelsOf = (board: { sql: any }, id: string) =>
  Effect.map(makeDb(board.sql).all<{ key: string; value: string }>("SELECT key, value FROM labels WHERE message_id = ?", id), (rows) =>
    Object.fromEntries(rows.map((l) => [l.key, l.value])),
  );

it.effect("a lease runs out on Effect's clock: the task reads ready, and another worker takes it", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada } = yield* crew(board, "ada");
    const t = yield* ada("tasks.create", { channel: "work", text: "job" });
    const c = yield* ada("tasks.claim", { id: t.id, lease: 10, as: "w1" });
    expect(c.claim.task).toMatchObject({ state: "claimed", leaseSecondsLeft: 10, holder: { handle: "ada/w1" } });
    expect((yield* ada("read", { target: t.id })).messages[0].labels["board.task"]).toBe("claimed");
    yield* board.advance("11 seconds");
    expect((yield* ada("read", { target: t.id })).messages[0].labels["board.task"]).toBe("ready");
    expect((yield* ada("tasks.list", { channel: "work", label: ["board.task=ready"] })).map((x: { id: string }) => x.id)).toEqual([t.id]);
    expect((yield* ada("overview", {})).tasks).toEqual({ ready: 1 });
    expect(codeOf(yield* ada("tasks.renew", { id: t.id, claim: c.claim.claim, as: "w1" }))).toBe("claim_lost");
    const next = yield* ada("tasks.claim", { channel: "work", from: ["ada"], as: "w2" });
    expect(next.claim.task.holder.handle).toBe("ada/w2");
    const expired = yield* ada("events", { after: "cur_0", types: ["task.expired"] });
    expect(expired.events.map((e: { payload: { holder: string } }) => e.payload.holder)).toEqual(["user:ada+w1"]);
  }).pipe(Effect.scoped),
);

it.effect("the lease sweep job records lapsed claims; prune drops old task changes", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada } = yield* crew(board, "ada");
    const db = makeDb(board.sql);
    const t = yield* ada("tasks.create", { channel: "work", text: "job" });
    yield* ada("tasks.claim", { id: t.id, lease: 10 });
    expect(yield* sweepLeases(db)).toEqual({ expired: 0 });
    // The lease-sweep job (jobs.ts) runs each minute, so it records the lapse by itself.
    yield* board.advance("1 minute");
    expect((yield* ada("events", { after: "cur_0", types: ["task.expired"] })).events).toHaveLength(1);
    expect(yield* sweepLeases(db)).toEqual({ expired: 0 });
    expect((yield* ada("tasks.list", { channel: "work" }))[0].state).toBe("ready");
    // Thirty days on the test clock is slow to step through: age the rows instead.
    const MONTH = 31 * 24 * 60 * 60 * 1000;
    yield* db.run("UPDATE events SET created_at = created_at - ?", MONTH);
    yield* db.run("UPDATE inbox_changes SET created_at = created_at - ?", MONTH);
    const pruned = yield* prune(db);
    expect(pruned.events).toBeGreaterThan(0);
    expect((yield* ada("events", { after: "cur_0", types: ["task.created", "task.expired"] })).events).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("a channel claim with wait polls until a task is ready, or times out", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada } = yield* crew(board, "ada");
    yield* ada("channels.create", { path: "work" });
    const waiting = yield* Effect.forkChild(ada("tasks.claim", { channel: "work", wait: 30 }));
    yield* board.advance("2 seconds");
    const t = yield* ada("tasks.create", { channel: "work", text: "arrives later" });
    yield* board.advance("3 seconds");
    expect((yield* Fiber.join(waiting)).claim.task.id).toBe(t.id);

    const idle = yield* Effect.forkChild(ada("tasks.claim", { channel: "work", wait: 500, as: "w" }));
    yield* board.advance("51 seconds");
    expect(yield* Fiber.join(idle)).toEqual({ claimed: false, reason: "timeout" });
  }).pipe(Effect.scoped),
);

it.effect("completing a task readies those that waited only for it; settle and resume", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada } = yield* crew(board, "ada");
    const [a, b] = yield* ada("tasks.createMany", { channel: "work", tasks: [{ key: "a", text: "first" }, { text: "then", needs: ["a"] }] });
    expect(b.state).toBe("waiting");
    expect(codeOf(yield* ada("tasks.claim", { id: b.id }))).toBe("task_waiting");
    const c = yield* ada("tasks.claim", { channel: "work" });
    expect(c.claim.task.id).toBe(a.id);
    expect((yield* ada("tasks.complete", { id: a.id, claim: c.claim.claim, result: "done" })).result).toBe("done");
    expect((yield* ada("tasks.list", { channel: "work" })).map((t: { state: string }) => t.state)).toEqual(["ready"]);

    const held = yield* ada("tasks.block", { id: b.id, reason: "ask ada", kind: "input" });
    expect([held.state, held.reason, held.blockKind]).toEqual(["blocked", "ask ada", "input"]);
    expect((yield* ada("tasks.unblock", { id: b.id })).state).toBe("ready");
    const c2 = yield* ada("tasks.claim", { id: b.id });
    expect((yield* ada("tasks.release", { id: b.id, claim: c2.claim.claim })).state).toBe("ready");
    const c3 = yield* ada("tasks.claim", { id: b.id });
    expect((yield* ada("tasks.fail", { id: b.id, claim: c3.claim.claim, reason: "broke" })).state).toBe("failed");
    expect((yield* ada("tasks.reopen", { id: b.id })).state).toBe("ready");
    expect((yield* ada("tasks.cancel", { id: b.id, reason: "moot" })).state).toBe("canceled");
    expect(codeOf(yield* ada("tasks.assign", { id: a.id, pool: true }))).toBe("task_finished");
    expect(codeOf(yield* ada("tasks.assign", { id: b.id, to: "x", pool: true }))).toBe("task_finished");
  }).pipe(Effect.scoped),
);

it.effect("deleting a task's root cancels it unless it completed; editing it by someone else holds it", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    yield* ada("channels.create", { path: "general" });
    const t3 = yield* ada("tasks.create", { channel: "general", text: "will fail" });
    const c3 = yield* ada("tasks.claim", { id: t3.id });
    yield* ada("tasks.fail", { id: t3.id, claim: c3.claim.claim, reason: "nope" });
    yield* ada("remove", { id: t3.id });
    expect((yield* ada("read", { target: t3.id })).task.state).toBe("canceled");
    expect(yield* labelsOf(board, t3.id)).toEqual({});
    expect(codeOf(yield* ada("tasks.reopen", { id: t3.id }))).toBe("message_deleted");
    const t4 = yield* ada("tasks.create", { channel: "general", text: "will complete" });
    const c4 = yield* ada("tasks.claim", { id: t4.id });
    yield* ada("tasks.complete", { id: t4.id, claim: c4.claim.claim });
    yield* ada("remove", { id: t4.id });
    expect((yield* ada("read", { target: t4.id })).task.state).toBe("completed");
    const t5 = yield* ada("tasks.create", { channel: "general", text: "blocked then deleted" });
    yield* ada("tasks.block", { id: t5.id, reason: "wait" });
    yield* ada("remove", { id: t5.id });
    expect(codeOf(yield* ada("tasks.unblock", { id: t5.id }))).toBe("message_deleted");

    // The owner's own edit changes nothing; a profile of the owner's member counts as the owner.
    const t6 = yield* ada("tasks.create", { channel: "general", text: "spec" });
    yield* ada("edit", { id: t6.id, text: "spec, sharper" });
    expect((yield* ada("read", { target: t6.id })).task.state).toBe("ready");
    const t7 = yield* ada("tasks.create", { channel: "general", text: "by a profile", as: "planner" });
    yield* ada("edit", { id: t7.id, text: "edited by the member" });
    expect((yield* ada("read", { target: t7.id })).task.state).toBe("ready");
    yield* page.ada("access.grant", { to: "bob", scope: "general", can: ["read", "post", "manage"] });
    expect(codeOf(yield* bob("edit", { id: t6.id, text: "not yours" }))).toBe("not_author");
  }).pipe(Effect.scoped),
);

it.effect("small things: renew isn't activity, tasks.create with id takes the thread as it is", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada } = yield* crew(board, "ada");
    const db = makeDb(board.sql);
    const th = yield* ada("post", { channel: "general", text: "thread" });
    const task = yield* ada("tasks.create", { channel: "general", text: "long job" });
    const cl = yield* ada("tasks.claim", { id: task.id });
    const activity = () => Effect.map(db.one<{ a: number }>("SELECT activity_seq AS a FROM messages WHERE id = ?", task.id), (r) => r.a);
    const before = yield* activity();
    yield* ada("tasks.renew", { id: task.id, claim: cl.claim.claim });
    expect(yield* activity()).toBe(before);
    expect((yield* ada("events", { after: "cur_0", thread: task.id })).events.map((e: { type: string }) => e.type)).not.toContain("task.renewed");
    expect((yield* ada("events", { after: "cur_0", thread: task.id, all: true })).events.map((e: { type: string }) => e.type)).toContain("task.renewed");

    expect(codeOf(yield* ada("tasks.create", { id: th.message.id, labels: { a: "b" } }))).toBe("invalid_input");
    expect(codeOf(yield* ada("tasks.create", { id: th.message.id, idempotencyKey: "x" }))).toBe("invalid_input");
    expect(codeOf(yield* ada("tasks.create", { channel: "general" }))).toBe("invalid_input");
    const reserved = yield* ada("label", { id: th.message.id, set: { "board.task": "completed" } });
    expect(codeOf(reserved)).toBe("reserved_label");
    const made = yield* ada("tasks.create", { id: th.message.id });
    expect([made.id, made.message.labels["board.task"]]).toEqual([th.message.id, "ready"]);
    expect(codeOf(yield* ada("tasks.create", { id: th.message.id }))).toBe("task_exists");
    expect(codeOf(yield* ada("tasks.promote", { id: th.message.id, text: "mine" }))).toBe("not_synced");
  }).pipe(Effect.scoped),
);
