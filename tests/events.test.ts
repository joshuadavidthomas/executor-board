// Event label filters, task paging, lapsed leases and private events. From
// master's test-c-inbox-events (sections 25-27 and the private check).
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb } from "../src/db.ts";
import { crew, makeBoard } from "./harness.ts";

const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob");
  yield* c.ada("channels.create", { path: "general" });
  yield* c.page.ada("channels.create", { path: "secret", private: true });
  yield* c.page.ada("access.grant", { to: "bob", scope: "secret", can: ["read", "post"] });
  yield* c.page.ada("access.grant", { to: "bob", scope: "general", can: ["task.create", "task.assign"] });
  return { board, db: makeDb(board.sql), ...c };
});

type Ev = { type: string; messageId?: string; channel?: string; payload: unknown };

it.effect("label filters on events match the value a change left, and a thread's root labels", () =>
  Effect.gen(function* () {
    const { ada, bob } = yield* setup;
    const events = (args: Record<string, unknown>) => Effect.map(ada("events", { limit: 100, ...args }), (r) => r.events as Ev[]);
    const lab = yield* ada("post", { channel: "general", text: "labeled", labels: { state: "open" } });
    const c0 = (yield* ada("events", {})).cursor;
    yield* ada("label", { id: lab.message.id, set: { kind: "bug" } });
    yield* ada("label", { id: lab.message.id, set: { state: "closed" } });
    yield* bob("reply", { id: lab.message.id, text: "a reply in a labeled thread" });
    const other = yield* ada("post", { channel: "general", text: "other", labels: { state: "draft" } });
    const c1 = (yield* ada("events", {})).cursor;
    yield* ada("label", { id: other.message.id, set: { state: "review" } });
    const open = (yield* events({ after: c0, label: ["state=open"] })).map((e) => `${e.type}:${e.messageId === lab.message.id ? "lab" : "other"}`);
    expect(open).toContain("labels.changed:lab");
    expect(yield* events({ after: c1, label: ["state=open"] })).toEqual([]);
    expect((yield* events({ after: c0, label: ["state=closed"] })).map((e) => e.type)).toContain("message.posted");

    const qt = yield* ada("tasks.create", { channel: "general", text: "queue me" });
    const ct = (yield* ada("events", {})).cursor;
    const claimed = yield* ada("tasks.claim", { id: qt.id });
    yield* ada("tasks.complete", { id: qt.id, claim: claimed.claim.claim });
    expect((yield* events({ after: ct, label: ["board.task=ready"] })).map((e) => e.type)).toEqual(["task.claimed"]);
    expect((yield* events({ after: ct, label: ["board.task=completed"] })).map((e) => e.type)).toEqual(["task.completed"]);
  }).pipe(Effect.scoped),
);

it.effect("tasks.list pages by (created, id) with after", () =>
  Effect.gen(function* () {
    const { db, ada, bob } = yield* setup;
    yield* ada("tasks.create", { channel: "general", text: "one" });
    yield* ada("tasks.create", { channel: "general", text: "two" });
    for (let i = 0; i < 5; i++) yield* bob("tasks.create", { channel: "general", text: `page ${i}` });
    yield* db.run("UPDATE tasks SET created_at = 1");
    const all = (yield* bob("tasks.list", { state: "all", limit: 50 })).map((t: { id: string }) => t.id);
    const paged: string[] = [];
    let page = yield* bob("tasks.list", { state: "all", limit: 2 });
    for (let i = 0; i < 20 && page.length; i++) {
      paged.push(...page.map((t: { id: string }) => t.id));
      page = yield* bob("tasks.list", { state: "all", limit: 2, after: page.at(-1).id });
    }
    expect(all.length).toBeGreaterThanOrEqual(7);
    expect(paged).toEqual(all);
  }).pipe(Effect.scoped),
);

it.effect("a lapsed lease reads as ready before any sweep, in labels and filters", () =>
  Effect.gen(function* () {
    const { board, bob } = yield* setup;
    const lt = yield* bob("tasks.create", { channel: "general", text: "lease me", labels: { step: "x" } });
    yield* bob("tasks.claim", { id: lt.id, lease: 10 });
    yield* board.advance("11 seconds");
    const lr = yield* bob("read", { target: lt.id });
    expect([lr.messages[0].labels["board.task"], lr.task.state]).toEqual(["ready", "ready"]);
    const filtered = yield* bob("read", { target: "general", label: ["board.task=ready", "step=x"] });
    expect(filtered.threads.map((t: { root: { id: string } }) => t.root.id)).toContain(lt.id);
    expect((yield* bob("tasks.list", { label: ["board.task=ready"] })).map((t: { id: string }) => t.id)).toContain(lt.id);
  }).pipe(Effect.scoped),
);

it.effect("a private thread's events stay private once access goes", () =>
  Effect.gen(function* () {
    const { ada, bob, page } = yield* setup;
    const sp = yield* ada("post", { channel: "secret", text: "s", labels: { state: "open" } });
    yield* page.ada("access.revoke", { from: "bob", scope: "secret" });
    const seen = (yield* bob("events", { after: "cur_0", label: ["state=open"], limit: 200 })).events as Ev[];
    expect(seen.filter((e) => e.channel === "secret" || e.messageId === sp.message.id)).toEqual([]);
  }).pipe(Effect.scoped),
);
