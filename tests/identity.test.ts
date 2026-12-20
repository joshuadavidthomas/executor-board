// Identity: members from Session.current, handles, profiles, and who a write is by.
import { expect, it } from "@effect/vitest";
import { McpServer } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { requirePage } from "../src/acting.ts";
import { BoardFailure, toFailure } from "../src/errors.ts";
import { baseHandle, handleChoice } from "../src/handles.ts";
import { call, callAsPage, callWithKind, codeOf, makeBoard } from "./harness.ts";

it("a member's first handle is their email's name, else their name, else member", () => {
  expect(baseHandle({ email: "Ada.Lovelace@example.com" })).toBe("ada-lovelace");
  expect(baseHandle({ email: "josh+board@example.com", name: "Josh" })).toBe("josh");
  expect(baseHandle({ email: "__@example.com", name: "Grace Hopper" })).toBe("grace-hopper");
  expect(baseHandle({ name: "Ünïcode 名前" })).toBe("n-code");
  expect(baseHandle({ email: "board@example.com" })).toBe("member");
  expect(baseHandle({})).toBe("member");
  expect(handleChoice("ada", 1)).toBe("ada");
  expect(handleChoice("ada", 2)).toBe("ada-2");
  expect(handleChoice("a".repeat(32), 12)).toBe(`${"a".repeat(29)}-12`);
});

it.effect("members get unique handles on first sight and can change them", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    // apps/testing's session has a user id and no email or name, so both start from "member".
    const before = yield* call(board, "whoami", {}, "ada");
    expect(before).toMatchObject({ id: "user:ada", principal: "user:ada", handle: "member" });
    yield* call(board, "channels.create", { path: "general", asUser: true }, "ada");
    expect((yield* call(board, "whoami", {}, "bob")).handle).toBe("member-2");
    yield* call(board, "channels.create", { path: "general", asUser: true }, "bob");

    expect(yield* call(board, "handle.set", { handle: "Ada", asUser: true }, "ada")).toMatchObject({ handle: "ada" });
    expect(codeOf(yield* call(board, "handle.set", { handle: "ada", asUser: true }, "bob"))).toBe("handle_taken");
    expect(codeOf(yield* call(board, "handle.set", { handle: "github", asUser: true }, "bob"))).toBe("handle_reserved");
    expect(codeOf(yield* call(board, "handle.set", { handle: "no spaces", asUser: true }, "bob"))).toBe("invalid_handle");

    yield* call(board, "post", { channel: "general", text: "from a profile", as: "fixer-1" }, "ada");
    yield* call(board, "handle.set", { handle: "lovelace", asUser: true }, "ada");
    const handles = (yield* call(board, "actors", {}, "ada")).map((a: { handle: string }) => a.handle);
    expect(handles).toEqual(["lovelace", "lovelace/fixer-1", "member-2"]);
    expect(codeOf(yield* call(board, "handle.set", { handle: "x" }, "ada"))).toBe("profile_required");
  }).pipe(Effect.scoped),
);

it.effect("an agent's write names a profile or asUser; with neither it writes nothing", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const refused = yield* call(board, "post", { channel: "general", text: "who am I?" }, "ada");
    expect(codeOf(refused)).toBe("profile_required");
    const [actors, channels] = yield* Effect.all([
      board.sql<{ n: number }>`SELECT count(*) AS n FROM actors`,
      board.sql<{ n: number }>`SELECT count(*) AS n FROM channels`,
    ]);
    expect([actors[0]!.n, channels[0]!.n]).toEqual([0, 0]);

    expect(codeOf(yield* call(board, "post", { channel: "general", text: "x", as: "bot", asUser: true }, "ada"))).toBe("invalid_as");
    const asProfile = yield* call(board, "post", { channel: "general", text: "as a profile", as: "Fixer-1" }, "ada");
    expect(asProfile.message.by).toMatchObject({ id: "user:ada+fixer-1", principal: "user:ada", profile: "fixer-1", handle: "member/fixer-1" });
    const asUser = yield* call(board, "post", { channel: "general", text: "as me", asUser: true }, "ada");
    expect(asUser.message.by).toMatchObject({ id: "user:ada", principal: "user:ada" });
    // The gateway's own kinds follow the same rule as a call with no header.
    for (const kind of ["tool", "mcp"] as const) {
      expect(codeOf(yield* callWithKind(board, kind, "reply", { id: asUser.message.id, text: "x" }, "ada"))).toBe("profile_required");
    }
    // Reads need no name.
    expect((yield* call(board, "read", { target: "general" }, "ada")).threads).toHaveLength(2);
  }).pipe(Effect.scoped),
);

it.effect("a bad profile name fails the input's schema and writes nothing", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const result = yield* board.callTool("post", { channel: "general", text: "x", as: "1-not-a-name" }, { as: "ada" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Invalid param/);
    expect((yield* board.sql<{ n: number }>`SELECT count(*) AS n FROM messages`)[0]!.n).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("the page writes as the member, and takes no profile", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const posted = yield* callAsPage(board, "post", { channel: "general", text: "from the page" }, "ada");
    expect(posted.message.by).toMatchObject({ id: "user:ada" });
    expect(posted.message.provenance).toMatchObject({ actorKind: "principal" });
    const asProfile = yield* callAsPage(board, "post", { channel: "general", text: "x", as: "bot" }, "ada");
    expect(codeOf(asProfile)).toBe("invalid_as");
  }).pipe(Effect.scoped),
);

// A tool behind requirePage, to show the helper on its own; later phases put
// approvals, access changes and channel removal behind it.
const Approve = Tool.make("approve", { success: Schema.Struct({ approved: Schema.Boolean }), failure: BoardFailure });
const PageOnly = Toolkit.make(Approve);
const pageOnlyApp = McpServer.toolkit(PageOnly).pipe(
  Layer.provide(PageOnly.toLayer({ approve: () => toFailure(Effect.as(requirePage("approve tasks"), { approved: true })) })),
  Layer.provide(McpServer.layerHttpRequestScoped({ name: "t", version: "0", path: "/mcp", protocols: [McpProtocol.v2026_07_28] })),
);

it.effect("requirePage lets the page through and refuses agents", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(pageOnlyApp as never);
    expect(yield* callAsPage(board, "approve", {}, "ada")).toEqual({ approved: true });
    expect(codeOf(yield* call(board, "approve", {}, "ada"))).toBe("page_only");
    expect(codeOf(yield* callWithKind(board, "tool", "approve", {}, "ada"))).toBe("page_only");
  }).pipe(Effect.scoped),
);
