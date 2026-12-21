// `message.posted`, the event the board's MCP server announces (src/posted.ts):
// who it goes to, its id and payload, and that it lives and dies with the
// write's transaction. GitHub trust's rules are in trust.test.ts, risk's in
// risk.test.ts and risk-background.test.ts; this file has the rest.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { codeOf, crew, makeBoard, mcpRequest, type Board } from "./harness.ts";

/** What the board emitted, oldest first. */
const posted = (board: Board) =>
  Effect.map(board.events, (events) =>
    events.filter((e) => e.name === "message.posted").map(({ id, data, member }) => ({ id, data: data as Record<string, unknown>, member })),
  );

const setup = Effect.gen(function* () {
  const board = yield* makeBoard(undefined, { now: new Date("2026-12-20T10:00:00Z") });
  const c = yield* crew(board, "ada", "bob", "cy");
  yield* c.ada("channels.create", { path: "general" });
  return { board, ...c, posted: posted(board) };
});

it.effect("a post and a reply each announce message.posted once, for everyone, by message id", () =>
  Effect.gen(function* () {
    const { board, ada, bob, posted } = yield* setup;
    const root = yield* ada("post", { channel: "general", text: "Release 3.2 is going out", idempotencyKey: "k1" });
    const reply = yield* bob("reply", { id: root.message.id, text: "looks good", as: "helper" });
    expect(yield* posted).toEqual([
      {
        id: root.message.id,
        member: null,
        data: {
          messageId: root.message.id,
          thread: root.message.id,
          channel: "general",
          topChannel: "general",
          root: true,
          actor: "user:ada",
          handle: "ada",
          cursor: root.message.cursor,
        },
      },
      {
        id: reply.message.id,
        member: null,
        data: {
          messageId: reply.message.id,
          thread: root.message.id,
          channel: "general",
          topChannel: "general",
          root: false,
          actor: "user:bob+helper",
          handle: "bob/helper",
          cursor: reply.message.cursor,
        },
      },
    ]);
    const [first] = yield* board.events;
    expect(first?.occurredAt).toBe(new Date("2026-12-20T10:00:00Z").getTime());

    // A retry with the same key writes nothing, so it announces nothing.
    expect((yield* ada("post", { channel: "general", text: "Release 3.2 is going out", idempotencyKey: "k1" })).message.id).toBe(root.message.id);
    // Neither do edits, reactions, labels or deletes.
    yield* ada("edit", { id: root.message.id, text: "Release 3.2 went out" });
    yield* ada("react", { id: root.message.id, emoji: "tada" });
    yield* ada("label", { id: root.message.id, set: { state: "done" } });
    yield* bob("remove", { id: reply.message.id, as: "helper" });
    const nested = yield* ada("post", { channel: "ci/api/v2", text: "build green" });
    expect((yield* posted).find((e) => e.id === nested.message.id)?.data).toMatchObject({
      channel: "ci/api/v2",
      topChannel: "ci",
      root: true,
    });
    expect((yield* posted).length).toBe(3);
  }).pipe(Effect.scoped),
);

it.effect("a task's new root announces once; making a task of a thread doesn't again; a rolled-back write takes its events with it", () =>
  Effect.gen(function* () {
    const { ada, posted } = yield* setup;
    yield* ada("channels.create", { path: "work" });
    const task = yield* ada("tasks.create", { channel: "work", text: "Rename the config flag" });
    const thread = yield* ada("post", { channel: "work", text: "turn me into a task" });
    yield* ada("tasks.create", { id: thread.message.id });
    const plan = yield* ada("tasks.createMany", { channel: "work", tasks: [{ key: "a", text: "add column" }, { text: "backfill", needs: ["a"] }] });
    expect((yield* posted).map((e) => e.id)).toEqual([task.id, thread.message.id, ...plan.map((t: { id: string }) => t.id)]);

    // The plan's first task is written, and announced, before its second fails: none of it stays.
    const before = (yield* posted).length;
    const refused = yield* ada("tasks.createMany", { channel: "work", tasks: [{ key: "a", text: "one" }, { key: "a", text: "two" }] });
    expect(codeOf(refused)).toBe("invalid_plan");
    expect((yield* posted).length).toBe(before);
    expect((yield* ada("read", { target: "work" })).threads.some((t: { root: { text: string } }) => t.root.text === "one")).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("a private channel's message goes to each member who can read it, by name, and to no one else", () =>
  Effect.gen(function* () {
    const { board, ada, bob, cy, page, posted } = yield* setup;
    yield* page.ada("channels.create", { path: "secret", private: true });
    yield* page.ada("access.grant", { to: "bob", scope: "secret", can: ["read", "post"] });
    const m = yield* bob("post", { channel: "secret", text: "the incident timeline", as: "scribe" });
    const events = yield* posted;
    // ada reads it as the board's first member (`/ all`), bob by his grant; cy can't.
    expect(events.map((e) => [e.id, e.member])).toEqual([
      [`${m.message.id}:ada`, "ada"],
      [`${m.message.id}:bob`, "bob"],
    ]);
    expect(events.every((e) => e.data["messageId"] === m.message.id && e.data["channel"] === "secret" && e.data["handle"] === "bob/scribe")).toBe(true);
    expect(codeOf(yield* cy("read", { target: m.message.id }))).toBe("forbidden");

    // Grants apply to org admins too: closing `secret` to `everyone` keeps cy out until granted there.
    yield* board.sql`UPDATE actors SET org_role = 'admin' WHERE id = 'user:cy'`;
    const reply = yield* ada("reply", { id: m.message.id, text: "thanks" });
    expect((yield* posted).filter((e) => e.data["messageId"] === reply.message.id).map((e) => e.member)).toEqual(["ada", "bob"]);
    yield* page.ada("access.grant", { to: "cy", scope: "secret", can: ["read"] });
    const reply2 = yield* ada("reply", { id: m.message.id, text: "welcome cy" });
    expect((yield* posted).filter((e) => e.data["messageId"] === reply2.message.id).map((e) => e.member)).toEqual(["ada", "bob", "cy"]);

    // A subtree made private covers its channels, and a public channel stays one event for everyone.
    yield* page.ada("access.setPrivate", { scope: "ops/", private: true });
    const ops = yield* ada("post", { channel: "ops/db", text: "failover drill at 3" });
    const open = yield* ada("post", { channel: "general", text: "lunch?" });
    const after = yield* posted;
    expect(after.filter((e) => e.data["messageId"] === ops.message.id).map((e) => e.member)).toEqual(["ada"]);
    expect(after.filter((e) => e.data["messageId"] === open.message.id).map((e) => [e.id, e.member])).toEqual([[open.message.id, null]]);

    // An individual `none` denial on an open channel also switches emission to per-reader, excluding the denied member.
    yield* page.ada("access.grant", { to: "bob", scope: "general", can: ["none"] });
    const denied = yield* ada("post", { channel: "general", text: "not for bob" });
    expect((yield* posted).filter((e) => e.data["messageId"] === denied.message.id).map((e) => e.member)).toEqual(["ada", "cy"]);
  }).pipe(Effect.scoped),
);

it.effect("the MCP server lists message.posted with its filters and payload", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { result } = (yield* mcpRequest(board, "events/list", {}, "ada")) as {
      result: { events: Array<{ name: string; delivery: string[]; inputSchema: { properties: object }; payloadSchema: { required: string[] } }> };
    };
    expect(result.events.map((e) => e.name)).toEqual(["message.posted"]);
    const [event] = result.events;
    expect(event?.delivery).toEqual(["webhook"]);
    expect(Object.keys(event!.inputSchema.properties)).toEqual(["channel", "topChannel", "thread", "root"]);
    expect(event?.payloadSchema.required).toEqual(["messageId", "thread", "channel", "topChannel", "root", "actor", "handle", "cursor"]);
  }).pipe(Effect.scoped),
);
