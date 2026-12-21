// Task permissions: posting doesn't make or take work. ada (admin) makes
// "work"; bob, cy and dan are plain members until granted. From
// master's test-f-security, the task parts of test-a-leaks, and the
// checks of the gaps-test script.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb } from "../src/db.ts";
import { codeOf, crew, makeBoard } from "./harness.ts";

it.effect("a member without task permissions can post but not make or take work", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    yield* ada("channels.create", { path: "work" });
    const adaTask = yield* ada("tasks.create", { channel: "work", text: "ada's task" });
    const stateOf = (id: string) => Effect.map(ada("tasks.list", { channel: "work", state: "all" }), (ts) => ts.find((t: { id: string }) => t.id === id)?.state);

    expect((yield* bob("post", { channel: "work", text: "hello" })).message.id).toMatch(/^msg_/);
    expect(codeOf(yield* bob("tasks.create", { channel: "work", text: "do it" }))).toBe("forbidden");
    expect(codeOf(yield* bob("tasks.createMany", { channel: "work", tasks: [{ text: "do it" }] }))).toBe("forbidden");
    const bobThread = yield* bob("post", { channel: "work", text: "an issue someone filed" });
    expect(codeOf(yield* bob("tasks.create", { id: bobThread.message.id }))).toBe("forbidden");
    expect(codeOf(yield* ada("tasks.claim", { id: bobThread.message.id }))).toBe("not_a_task");
    expect(codeOf(yield* bob("tasks.claim", { id: adaTask.id }))).toBe("forbidden");
    expect(yield* bob("tasks.claim", { channel: "work", from: ["ada"] })).toEqual({ claimed: false, reason: "nothing_ready" });
    expect(yield* stateOf(adaTask.id)).toBe("ready");

    yield* page.ada("access.grant", { to: "bob", scope: "work", can: ["task.create"] });
    expect(codeOf(yield* bob("tasks.create", { channel: "work", text: "x", for: "w" }))).toBe("forbidden");
    const bobTask = yield* bob("tasks.create", { channel: "work", text: "bob's task" });
    expect(bobTask.state).toBe("ready");
    expect((yield* bob("tasks.create", { id: bobThread.message.id })).id).toBe(bobThread.message.id);
    expect(codeOf(yield* bob("tasks.assign", { id: bobTask.id, to: "w" }))).toBe("forbidden");
    expect(codeOf(yield* bob("tasks.claim", { id: bobTask.id }))).toBe("forbidden");
    yield* page.ada("access.grant", { to: "bob", scope: "work", can: ["task.assign"] });
    expect((yield* bob("tasks.assign", { id: bobTask.id, to: "w" })).assignee.handle).toBe("bob/w");
    expect(codeOf(yield* bob("tasks.claim", { id: bobTask.id, as: "w" }))).toBe("forbidden");
    expect((yield* bob("tasks.claim", { channel: "work", as: "w" })).claimed).toBe(false);
    expect(yield* stateOf(bobTask.id)).toBe("ready");
  }).pipe(Effect.scoped),
);

it.effect("whoever created a channel holds the task permissions there; `all` includes them", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, cy, dan, page } = yield* crew(board, "ada", "cy", "dan");
    yield* ada("channels.create", { path: "work" });
    const adaTask = yield* ada("tasks.create", { channel: "work", text: "ada's task" });
    yield* cy("channels.create", { path: "cys" });
    const plan = yield* cy("tasks.createMany", { channel: "cys", tasks: [{ key: "a", text: "first" }, { text: "second", needs: ["a"], for: "w" }] });
    expect([plan.length, plan[1].assignee.handle, plan[1].state]).toEqual([2, "cy/w", "waiting"]);
    const first = yield* cy("tasks.claim", { id: plan[0].id });
    expect(first.claimed).toBe(true);
    yield* cy("tasks.complete", { id: plan[0].id, claim: first.claim.claim });
    expect((yield* cy("tasks.claim", { channel: "cys", as: "w" })).claim.task.id).toBe(plan[1].id);
    const viaProfile = yield* cy("tasks.create", { channel: "cys", text: "for a profile", as: "bot" });
    expect((yield* cy("tasks.claim", { channel: "cys", as: "bot" })).claim.task.id).toBe(viaProfile.id);
    expect(codeOf(yield* cy("tasks.claim", { id: adaTask.id }))).toBe("forbidden");
    expect((yield* dan("tasks.create", { channel: "dans", text: "a new channel's first task" })).state).toBe("ready");

    yield* page.ada("access.grant", { to: "cy", scope: "work", can: ["all"] });
    expect((yield* cy("tasks.create", { channel: "work", text: "cy's work task" })).state).toBe("ready");
    expect((yield* cy("tasks.claim", { id: adaTask.id })).claimed).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("a channel claim takes your own tasks unless `from` names others", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, dan, page } = yield* crew(board, "ada", "dan");
    yield* ada("channels.create", { path: "work" });
    yield* page.ada("access.grant", { to: "dan", scope: "work", can: ["task.claim"] });
    const second = yield* ada("tasks.create", { channel: "work", text: "ada's task" });
    expect((yield* dan("tasks.claim", { channel: "work", as: "agent" })).claimed).toBe(false);
    expect((yield* dan("tasks.claim", { channel: "work", from: ["ada"], as: "agent" })).claim.task.id).toBe(second.id);
  }).pipe(Effect.scoped),
);

it.effect("revoking a grant stops a claim at its next step", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, dan, page } = yield* crew(board, "ada", "dan");
    yield* ada("channels.create", { path: "work" });
    yield* page.ada("access.grant", { to: "dan", scope: "work", can: ["task.claim"] });
    const job = yield* ada("tasks.create", { channel: "work", text: "long job" });
    const held = yield* dan("tasks.claim", { id: job.id, as: "agent" });
    const token = { id: job.id, claim: held.claim.claim, as: "agent" };
    expect((yield* dan("tasks.renew", token)).state).toBe("claimed");
    yield* page.ada("access.revoke", { from: "dan", scope: "work", can: ["task.claim"] });
    for (const [name, extra] of [
      ["tasks.renew", {}],
      ["tasks.complete", { result: "done" }],
      ["tasks.fail", { reason: "no" }],
      ["tasks.block", { reason: "help?" }],
      ["tasks.release", {}],
    ] as const) {
      expect([name, codeOf(yield* dan(name, { ...token, ...extra }))]).toEqual([name, "forbidden"]);
    }
    yield* page.ada("access.grant", { to: "dan", scope: "work", can: ["read", "task.claim"] });
    yield* page.ada("access.setPrivate", { scope: "work", private: true });
    yield* page.ada("access.revoke", { from: "dan", scope: "work", can: ["read"] });
    expect(codeOf(yield* dan("tasks.renew", token))).toBe("forbidden");
    yield* page.ada("access.grant", { to: "dan", scope: "work", can: ["read"] });
    expect((yield* dan("tasks.complete", { ...token, result: "done" })).state).toBe("completed");
    expect(codeOf(yield* dan("tasks.renew", token))).toBe("claim_lost");
  }).pipe(Effect.scoped),
);

it.effect("labels on tasks take `label`, and keys name one plan", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    yield* page.ada("channels.create", { path: "secret", private: true });
    yield* page.ada("access.grant", { to: "bob", scope: "secret", can: ["read", "post", "task.create"] });
    expect(codeOf(yield* bob("tasks.create", { channel: "secret", text: "t", labels: { k: "v" } }))).toBe("forbidden");
    expect(codeOf(yield* bob("tasks.createMany", { channel: "secret", tasks: [{ text: "t", labels: { k: "v" } }] }))).toBe("forbidden");

    yield* bob("channels.create", { path: "lobby" });
    yield* bob("post", { channel: "lobby", text: "once", idempotencyKey: "k1" });
    const plan = yield* bob("tasks.createMany", { channel: "lobby", tasks: [{ text: "p" }], idempotencyKey: "plan" });
    expect((yield* bob("tasks.createMany", { channel: "lobby", tasks: [{ text: "p" }], idempotencyKey: "plan" }))[0].id).toBe(plan[0].id);
    expect(codeOf(yield* bob("tasks.createMany", { channel: "general", tasks: [{ text: "p" }], idempotencyKey: "plan" }))).toBe("idempotency_key_reused");
    expect(codeOf(yield* bob("tasks.create", { channel: "lobby", text: "once", idempotencyKey: "k1" }))).toBe("idempotency_key_reused");
    const made = yield* bob("tasks.create", { channel: "lobby", text: "t", idempotencyKey: "k9" });
    expect((yield* bob("tasks.create", { channel: "lobby", text: "t", idempotencyKey: "k9" })).id).toBe(made.id);
    expect(codeOf(yield* bob("tasks.createMany", { channel: "lobby", tasks: [] }))).toBe("invalid_plan");
    const big = Array.from({ length: 15 }, (_, i) => ({ text: `t${i}` }));
    expect(codeOf(yield* bob("tasks.createMany", { channel: "lobby", tasks: big, idempotencyKey: "big" }))).toBe("plan_too_large");
    expect(codeOf(yield* bob("tasks.createMany", { channel: "lobby", tasks: [{ text: "a", needs: ["nope"] }] }))).toBe("invalid_plan");
  }).pipe(Effect.scoped),
);

it.effect("a prerequisite in a channel you can't read shows as hidden, and can't be named", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    yield* page.ada("channels.create", { path: "secret", private: true });
    yield* bob("channels.create", { path: "lobby" });
    const secretTask = yield* ada("tasks.create", { channel: "secret", text: "secret work" });
    expect(codeOf(yield* bob("tasks.create", { channel: "lobby", text: "t", needs: [secretTask.id] }))).toBe("forbidden");
    const adaPublic = yield* ada("tasks.create", { channel: "lobby", text: "pub", needs: [secretTask.id] });
    expect(adaPublic.state).toBe("waiting");
    const seen = (yield* bob("tasks.list", { channel: "lobby" })).find((t: { id: string }) => t.id === adaPublic.id);
    expect(seen.needs[0].state).toBe("hidden");
    expect((yield* bob("read", { target: adaPublic.id })).task.needs[0].state).toBe("hidden");
    const bobTask = yield* bob("tasks.create", { channel: "lobby", text: "bt" });
    expect(codeOf(yield* bob("tasks.needs", { id: bobTask.id, needs: [secretTask.id] }))).toBe("forbidden");
    expect(codeOf(yield* bob("tasks.needs", { id: bobTask.id, needs: [bobTask.id] }))).toBe("invalid_needs");
  }).pipe(Effect.scoped),
);

it.effect("a channel claim counts only the channels you can read", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    const db = makeDb(board.sql);
    for (let i = 0; i < 51; i++) yield* db.run("INSERT INTO channels (path, created_by, created_at) VALUES (?, 'user:ada', 0)", `hush/c${i}`);
    yield* page.ada("access.setPrivate", { scope: "hush/", private: true });
    expect(codeOf(yield* ada("tasks.claim", { channel: "hush/" }))).toBe("channel_tree_too_large");
    expect(yield* bob("tasks.claim", { channel: "hush/" })).toEqual({ claimed: false, reason: "nothing_ready" });
    // Six channels for forty profiles is 240 places to look, over the 200 a claim takes.
    for (let i = 0; i < 40; i++) {
      yield* db.run(
        "INSERT INTO actors (id, principal, profile, handle, handle_lower, created_at, updated_at) VALUES (?, 'user:x', ?, ?, ?, 0, 0)",
        `user:x+p${i}`, `p${i}`, `x/p${i}`, `x/p${i}`,
      );
    }
    for (let i = 0; i < 6; i++) yield* db.run("INSERT INTO channels (path, created_by, created_at) VALUES (?, 'user:ada', 0)", `mid/c${i}`);
    expect(codeOf(yield* ada("tasks.claim", { channel: "mid/", from: ["x/"] }))).toBe("claim_too_wide");
  }).pipe(Effect.scoped),
);

it.effect("a channel's manager may cancel and reopen others' tasks; others may not", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, cy, page } = yield* crew(board, "ada", "bob", "cy");
    yield* ada("channels.create", { path: "work" });
    yield* page.ada("access.grant", { to: "bob", scope: "work", can: ["task.create"] });
    const task = yield* bob("tasks.create", { channel: "work", text: "bob's task" });
    expect(codeOf(yield* cy("tasks.cancel", { id: task.id, reason: "no" }))).toBe("task_not_owned");
    yield* page.ada("access.grant", { to: "cy", scope: "work", can: ["manage"] });
    expect((yield* cy("tasks.cancel", { id: task.id, reason: "managed" })).state).toBe("canceled");
    expect((yield* cy("tasks.reopen", { id: task.id })).state).toBe("ready");
  }).pipe(Effect.scoped),
);
