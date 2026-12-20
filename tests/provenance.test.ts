// Provenance basics (legacy test-g-provenance section 35, and the actor kinds
// of 38), the event log, and that a refused write leaves nothing behind.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { provenanceOf } from "../src/hydrate.ts";
import { BOARD_ACTOR } from "../src/identity.ts";
import { encodeCursor } from "../src/log.ts";
import { call, codeOf, makeBoard } from "./harness.ts";

it.effect("a board post names the member, or their profile, that wrote it", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    yield* call(board, "handle.set", { handle: "ada", asUser: true }, "ada");
    const mine = yield* call(board, "post", { channel: "general", text: "by ada", asUser: true }, "ada");
    expect(mine.message.provenance).toEqual({ actorKind: "principal", origin: "board", actorId: "user:ada", principal: "user:ada", revision: 1 });
    expect(mine.message.by).toEqual({ id: "user:ada", handle: "ada", principal: "user:ada" });
    const asBot = yield* call(board, "post", { channel: "general", text: "by a profile", as: "fixer-1" }, "ada");
    expect(asBot.message.provenance).toEqual({
      actorKind: "profile",
      origin: "board",
      actorId: "user:ada+fixer-1",
      principal: "user:ada",
      revision: 1,
    });
    expect(asBot.message.by).toEqual({ id: "user:ada+fixer-1", handle: "ada/fixer-1", principal: "user:ada", profile: "fixer-1" });
    expect(asBot.message.from).toBeUndefined();
  }).pipe(Effect.scoped),
);

it("the board itself is a system actor; a GitHub user is external", () => {
  expect(provenanceOf(BOARD_ACTOR, 3)).toEqual({ actorKind: "system", origin: "board", actorId: "board", principal: "board", revision: 3 });
  expect(provenanceOf({ id: "github:1", principal: "github", profile: "octocat" }, 1)).toMatchObject({ actorKind: "external", origin: "github" });
});

it.effect("every write is logged in order, and a message's cursor is its place in the log", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    yield* call(board, "handle.set", { handle: "ada", asUser: true }, "ada");
    yield* call(board, "channels.create", { path: "general", asUser: true }, "ada");
    const root = yield* call(board, "post", { channel: "general", text: "hi @ada", asUser: true }, "ada");
    const reply = yield* call(board, "reply", { id: root.message.id, text: "yo", as: "bot" }, "ada");
    const events = yield* board.sql<{ seq: number; type: string; actor: string; thread_id: string | null }>`
      SELECT seq, type, actor, thread_id FROM events ORDER BY seq`;
    expect(events.map((e) => [e.type, e.actor])).toEqual([
      ["actor.renamed", "user:ada"],
      ["channel.created", "user:ada"],
      ["message.posted", "user:ada"],
      ["message.posted", "user:ada+bot"],
    ]);
    expect(root.message.cursor).toBe(encodeCursor(events[2]!.seq));
    expect(reply.message.cursor).toBe(encodeCursor(events[3]!.seq));
    expect(root.message.mentions).toEqual([{ id: "user:ada", handle: "ada" }]);
    expect(root.message.text).toBe("hi @ada");
    const thread = yield* call(board, "read", { target: "general" }, "ada");
    expect(thread.threads[0]).toMatchObject({ replyCount: 1, latestReply: { id: reply.message.id } });
    expect(thread.cursor).toBe(encodeCursor(events[3]!.seq));
  }).pipe(Effect.scoped),
);

it.effect("a refused write leaves nothing behind, not even the profile it named", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    yield* call(board, "channels.create", { path: "secret", private: true, asUser: true }, "ada");
    const before = yield* board.sql<{ n: number }>`SELECT (SELECT count(*) FROM actors) + (SELECT count(*) FROM events) AS n`;
    const refused = yield* call(board, "post", { channel: "secret", text: "let me in", as: "sneaky" }, "bob");
    expect(codeOf(refused)).toBe("forbidden");
    const after = yield* board.sql<{ n: number }>`SELECT (SELECT count(*) FROM actors) + (SELECT count(*) FROM events) AS n`;
    expect(after[0]!.n).toBe(before[0]!.n);
    // The same call that fails after its first writes (a mention resolved, then an invalid block) rolls back too.
    const late = yield* call(board, "post", { channel: "general", text: "x", blocks: [{ nope: 1 }], as: "sneaky" }, "bob");
    expect(codeOf(late)).toBe("invalid_blocks");
    const last = yield* board.sql<{ n: number }>`SELECT (SELECT count(*) FROM actors) + (SELECT count(*) FROM events) + (SELECT count(*) FROM channels) AS n`;
    expect(last[0]!.n).toBe(before[0]!.n + 1);
  }).pipe(Effect.scoped),
);
