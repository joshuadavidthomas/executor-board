// Inbox correctness: marks, added items, snoozes, waits, paging and pruned
// cursors. From legacy/tests test-c-inbox-events (sections 19-24). Times come
// from the test clock, so snoozes run out by advancing it.
import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { makeDb } from "../src/db.ts";
import { prune } from "../src/retention.ts";
import { codeOf, crew, type Board, type Calls } from "./harness.ts";
import { makeBoard } from "./harness.ts";

const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob");
  yield* c.ada("channels.create", { path: "general" });
  yield* c.page.ada("access.grant", { to: "bob", scope: "general", can: ["task.create", "task.assign"] });
  const item = (who: Calls, id: string, as?: string) =>
    Effect.map(who("inbox.list", { limit: 500, ...(as ? { as } : {}) }), (r) => r.items.find((i: { item: string }) => i.item === id));
  return { board, db: makeDb(board.sql), ...c, item };
});

/** A wait as an agent, with the test clock moved on so its sleeps end. */
const waited = (board: Board, who: Calls, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(who("inbox.wait", args));
    yield* board.advance("2 seconds");
    return yield* Fiber.join(fiber);
  });

it.effect("marking unread, and a task's root brought back", () =>
  Effect.gen(function* () {
    const { ada, bob, item } = yield* setup;
    const th = yield* ada("post", { channel: "general", text: "thread" });
    const early = yield* ada("reply", { id: th.message.id, text: "early reply" });
    yield* bob("inbox.follow", { thread: th.message.id });
    yield* ada("reply", { id: th.message.id, text: "late reply, @bob" });
    yield* bob("inbox.mark", { id: th.message.id });
    expect((yield* item(bob, th.message.id)).unread).toBe(false);
    expect(yield* bob("inbox.mark", { id: early.message.id, unread: true })).toMatchObject({ unreadCount: 2, unread: true });

    const tsk = yield* bob("tasks.create", { channel: "general", text: "bob's task", for: "w" });
    expect((yield* item(bob, tsk.id, "w")).unreadTask).toBe("assigned");
    yield* bob("inbox.mark", { id: tsk.id, as: "w" });
    expect((yield* item(bob, tsk.id, "w")).unreadTask).toBeUndefined();
    expect(yield* bob("inbox.mark", { id: tsk.id, unread: true, as: "w" })).toMatchObject({ unreadTask: "assigned", unread: true });
  }).pipe(Effect.scoped),
);

it.effect("added items count only themselves, unless followed", () =>
  Effect.gen(function* () {
    const { ada, bob, item } = yield* setup;
    const t2 = yield* ada("post", { channel: "general", text: "another" });
    const r2 = yield* ada("reply", { id: t2.message.id, text: "a reply to keep" });
    yield* bob("inbox.add", { id: r2.message.id });
    yield* ada("reply", { id: t2.message.id, text: "later reply" });
    expect((yield* item(bob, r2.message.id)).unreadCount).toBe(0);
    expect((yield* bob("inbox.mark", { id: r2.message.id, unread: true })).unreadCount).toBe(1);
    const t3 = yield* ada("post", { channel: "general", text: "add me" });
    yield* bob("inbox.add", { id: t3.message.id });
    yield* ada("reply", { id: t3.message.id, text: "not followed" });
    expect((yield* item(bob, t3.message.id)).unreadCount).toBe(0);
    yield* bob("inbox.follow", { thread: t3.message.id });
    yield* ada("reply", { id: t3.message.id, text: "now followed" });
    expect((yield* item(bob, t3.message.id)).unreadCount).toBeGreaterThanOrEqual(1);
  }).pipe(Effect.scoped),
);

it.effect("snoozes: replying clears one that ran out; inbox.wait returns one that ran out after the list, once", () =>
  Effect.gen(function* () {
    const { board, ada, bob, item } = yield* setup;
    const th = yield* ada("post", { channel: "general", text: "thread @bob" });
    yield* bob("inbox.snooze", { id: th.message.id, until: "1h" });
    expect(yield* item(bob, th.message.id)).toBeUndefined();
    yield* board.advance("61 minutes");
    expect((yield* item(bob, th.message.id)).unread).toBe(true);
    yield* bob("reply", { id: th.message.id, text: "on it" });
    expect((yield* item(bob, th.message.id)).unread).toBe(false);

    const t3 = yield* ada("post", { channel: "general", text: "later, @bob" });
    expect((yield* bob("inbox.snooze", { id: t3.message.id, until: "1m" })).snoozedUntil).toBeDefined();
    const listed = yield* bob("inbox.list", {});
    yield* board.advance("2 minutes");
    const w1 = yield* waited(board, bob, { after: listed.cursor, timeout: 1 });
    expect(w1).toMatchObject({ change: "unsnoozed", item: { item: t3.message.id } });
    expect((yield* waited(board, bob, { after: w1.cursor, timeout: 1 })).timedOut).toBe(true);
    expect((yield* waited(board, bob, { after: "ix_0", timeout: 1 })).cursor).toMatch(/^ix_/);
    expect(codeOf(yield* bob("inbox.snooze", { id: t3.message.id, until: "0m" }))).toBe("invalid_until");
  }).pipe(Effect.scoped),
);

it.effect("inbox.list pages by (time, item); a cursor from before a prune fails with cursor_expired", () =>
  Effect.gen(function* () {
    const { board, db, ada, bob } = yield* setup;
    const th = yield* ada("post", { channel: "general", text: "one @bob" });
    for (const text of ["two @bob", "three @bob", "four @bob"]) yield* ada("post", { channel: "general", text });
    yield* db.run("UPDATE inbox_items SET sort_at = 5 WHERE actor = 'user:bob'");
    const all = (yield* bob("inbox.list", { limit: 500 })).items.map((i: { item: string }) => i.item);
    const seen: string[] = [];
    let page = yield* bob("inbox.list", { limit: 1 });
    for (let i = 0; i < 20 && page.items.length; i++) {
      seen.push(...page.items.map((x: { item: string }) => x.item));
      if (!page.before) break;
      page = yield* bob("inbox.list", { limit: 1, before: page.before });
    }
    expect(all.length).toBeGreaterThan(2);
    expect(seen).toEqual(all);

    const oldCursor = (yield* bob("inbox.list", {})).cursor;
    yield* ada("reply", { id: th.message.id, text: "news 1" });
    yield* ada("reply", { id: th.message.id, text: "news 2" });
    yield* db.run("UPDATE inbox_changes SET created_at = created_at - ?", 31 * 24 * 60 * 60 * 1000);
    yield* prune(db);
    expect(codeOf(yield* waited(board, bob, { after: oldCursor, timeout: 1 }))).toBe("cursor_expired");
    const fresh = yield* bob("inbox.list", {});
    expect((yield* waited(board, bob, { after: fresh.cursor, timeout: 1 })).timedOut).toBe(true);
  }).pipe(Effect.scoped),
);
