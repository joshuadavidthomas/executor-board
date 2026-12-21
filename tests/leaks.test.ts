// Private-channel leaks through follows, waits, events, cursors and the
// inbox. From master's test-a-leaks sections 1-3, 9 and 10; the rest of
// it is in access.test.ts and task-permissions.test.ts, and sync links (5)
// in sync-link.test.ts.
import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { makeDb } from "../src/db.ts";
import { codeOf, crew, makeBoard, type Board, type Calls } from "./harness.ts";

const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob", "cy");
  yield* c.ada("channels.create", { path: "general" });
  yield* c.bob("channels.create", { path: "lobby" });
  expect((yield* c.page.ada("channels.create", { path: "secret", private: true })).private).toBe(true);
  return { board, db: makeDb(board.sql), ...c };
});

/** A call that may sleep, with the test clock moved on past its timeout. */
const settled = (board: Board, who: Calls, name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(who(name, args));
    yield* board.advance("5 seconds");
    return yield* Fiber.join(fiber);
  });

it.effect("mentions in unreadable channels don't follow or arrive; inbox.follows hides what you can't read", () =>
  Effect.gen(function* () {
    const { db, ada, bob, page } = yield* setup;
    const pub = yield* ada("post", { channel: "general", text: "public thread" });
    yield* bob("inbox.follow", { thread: pub.message.id });
    yield* bob("inbox.follow", { channel: "general" });
    const sec = yield* ada("post", { channel: "secret", text: "hey @bob look" });
    expect(yield* db.all("SELECT 1 FROM follows WHERE actor = 'user:bob' AND target = ?", sec.message.id)).toEqual([]);
    expect((yield* bob("inbox.list", {})).items.map((i: { thread: string }) => i.thread)).not.toContain(sec.message.id);
    yield* page.ada("access.setPrivate", { scope: "general", private: true });
    expect(yield* bob("inbox.follows", {})).toEqual({ channels: [], threads: [] });
    yield* page.ada("access.setPrivate", { scope: "general", private: false });
    expect((yield* bob("inbox.follows", {})).threads).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect("wait reloads access on every look", () =>
  Effect.gen(function* () {
    const { board, ada, bob, page } = yield* setup;
    yield* page.ada("access.grant", { to: "bob", scope: "secret", can: ["read"] });
    const seen = yield* Effect.forkChild(bob("wait", { channel: "secret", after: (yield* bob("events", {})).cursor, timeout: 3 }));
    yield* board.advance("500 millis");
    const before = yield* ada("post", { channel: "secret", text: "before revoke" });
    yield* board.advance("5 seconds");
    expect((yield* Fiber.join(seen)).event.messageId).toBe(before.message.id);

    const start = (yield* bob("events", {})).cursor;
    const waiting = yield* Effect.forkChild(bob("wait", { channel: "secret", after: start, timeout: 3 }));
    yield* board.advance("500 millis");
    yield* page.ada("access.revoke", { from: "bob", scope: "secret" });
    yield* ada("post", { channel: "secret", text: "after revoke" });
    yield* board.advance("5 seconds");
    expect((yield* Fiber.join(waiting)).timedOut).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("message-less events go only to those who read everything; msg_ cursors in private channels aren't found", () =>
  Effect.gen(function* () {
    const { board, ada, bob, cy, page } = yield* setup;
    const sec = yield* ada("post", { channel: "secret", text: "hidden" });
    yield* page.ada("access.setPrivate", { scope: "vault/", private: true });
    const all = (who: Calls) => Effect.map(who("events", { after: "cur_0", limit: 200 }), (r) => r.events as { type: string; messageId?: string; channel?: string }[]);
    const bobs = yield* all(bob);
    expect(bobs.filter((e) => !e.messageId).map((e) => e.type)).toEqual([]);
    expect(bobs.filter((e) => e.channel === "secret")).toEqual([]);
    expect((yield* all(ada)).some((e) => e.type === "channel.created")).toBe(true);
    yield* page.ada("access.grant", { to: "bob", scope: "vault/a", can: ["read"] });
    expect((yield* all(bob)).filter((e) => !e.messageId)).toEqual([]);
    // A grant at `/` doesn't get cy into closed scopes (`secret`, `vault/`): the more specific pattern decides first.
    yield* page.ada("access.grant", { to: "cy", scope: "/", can: ["read"] });
    expect((yield* all(cy)).filter((e) => !e.messageId)).toEqual([]);
    yield* page.ada("access.grant", { to: "cy", scope: "secret", can: ["read"] });
    yield* page.ada("access.grant", { to: "cy", scope: "vault/", can: ["read"] });
    expect((yield* all(cy)).some((e) => e.type === "channel.created")).toBe(true);

    expect(codeOf(yield* bob("events", { after: sec.message.id }))).toBe("message_not_found");
    expect(codeOf(yield* settled(board, bob, "wait", { after: sec.message.id, timeout: 1 }))).toBe("message_not_found");
    expect(codeOf(yield* bob("events", { after: "cur_0", thread: sec.message.id }))).toBe("message_not_found");
  }).pipe(Effect.scoped),
);

it.effect("inbox.add, mark, snooze and wait respect read; follows need it too", () =>
  Effect.gen(function* () {
    const { board, ada, bob, page } = yield* setup;
    const secretTask = yield* ada("tasks.create", { channel: "secret", text: "secret work" });
    expect(codeOf(yield* bob("inbox.add", { id: secretTask.id }))).toBe("forbidden");
    yield* page.ada("access.grant", { to: "bob", scope: "secret", can: ["read"] });
    const sec2 = yield* ada("post", { channel: "secret", text: "hello @bob" });
    const listed = yield* bob("inbox.list", {});
    expect(listed.items.map((i: { thread: string }) => i.thread)).toContain(sec2.message.id);
    yield* ada("reply", { id: sec2.message.id, text: "more" });
    yield* page.ada("access.revoke", { from: "bob", scope: "secret", can: ["read"] });
    expect(codeOf(yield* bob("inbox.mark", { id: sec2.message.id }))).toBe("not_in_inbox");
    expect(codeOf(yield* bob("inbox.snooze", { id: sec2.message.id, until: "1h" }))).toBe("not_in_inbox");
    expect(codeOf(yield* bob("inbox.unsnooze", { id: sec2.message.id }))).toBe("not_in_inbox");
    expect((yield* settled(board, bob, "inbox.wait", { after: listed.cursor, timeout: 1 })).timedOut).toBe(true);

    expect(codeOf(yield* bob("inbox.follow", { channel: "secret/" }))).toBe("forbidden");
    expect(codeOf(yield* bob("inbox.unfollow", { thread: sec2.message.id }))).toBe("forbidden");
    expect((yield* bob("inbox.follow", { channel: "lobby/" })).target).toBe("lobby/");
  }).pipe(Effect.scoped),
);
