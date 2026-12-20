// The page's route (src/http/tools-route.ts): the same tools as MCP, as the
// member, with page-only actions open to a request from the app's address
// and refusals carrying the board's code to the page.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { crew, makeBoard, routeCall } from "./harness.ts";

const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob");
  yield* c.ada("channels.create", { path: "work" });
  const page = (name: string, args: unknown, who = "ada") => routeCall(board, name, args, who);
  return { board, ...c, page };
});

it.effect("runs a tool as the member and answers what MCP answers", () =>
  Effect.gen(function* () {
    const { ada, page } = yield* setup;
    const posted = yield* page("post", { channel: "work", text: "From the page" });
    expect(posted.status).toBe(200);
    expect(posted.body.message).toMatchObject({ channel: "work", text: "From the page", by: { handle: "ada" }, provenance: { actorKind: "principal" } });
    const read = yield* page("read", { target: posted.body.message.id });
    expect(read.body).toEqual(yield* ada("read", { target: posted.body.message.id }));
  }).pipe(Effect.scoped),
);

it.effect("page-only actions work from the page and nowhere else", () =>
  Effect.gen(function* () {
    const { board, ada, page } = yield* setup;
    const configured = yield* page("approvals.configure", { scope: "work", require: "all" });
    expect(configured).toMatchObject({ status: 200, body: { require: "all", policyScope: "work" } });
    const task = yield* ada("tasks.create", { channel: "work", text: "Ship it" });
    expect((yield* page("tasks.approve", { id: task.id })).body).toMatchObject({ approval: { by: { handle: "ada" } } });
    // The agent path: MCP, and the route without the host's request kind.
    expect((yield* ada("tasks.revokeApproval", { id: task.id })).code).toBe("page_only");
    const asAgent = yield* routeCall(board, "tasks.revokeApproval", { id: task.id }, "ada", "tool");
    expect(asAgent).toMatchObject({ status: 403, body: { _tag: "BoardError", code: "page_only" } });
    const noHeader = yield* routeCall(board, "access.grant", { to: "bob", scope: "work", can: ["manage"] }, "ada", null);
    expect(noHeader.body.code).toBe("page_only");
    expect((yield* page("tasks.revokeApproval", { id: task.id })).body.approval).toBeNull();
  }).pipe(Effect.scoped),
);

it.effect("a refusal reaches the page with its code, message and status", () =>
  Effect.gen(function* () {
    const { page } = yield* setup;
    const forbidden = yield* page("access.grant", { to: "ada", scope: "work", can: ["manage"] }, "bob");
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toMatchObject({ _tag: "BoardError", code: "forbidden" });
    expect(forbidden.body.message.length).toBeGreaterThan(0);
    expect(yield* page("read", { target: "msg_missing" })).toMatchObject({ status: 404, body: { code: "message_not_found" } });
    expect(yield* page("post", { channel: "work", text: "Hi", as: "fixer-1" })).toMatchObject({ status: 422, body: { code: "invalid_as" } });
    expect(yield* page("post", { channel: "work" })).toMatchObject({ status: 422, body: { code: "invalid_input" } });
    expect(yield* page("nope", {})).toMatchObject({ status: 404, body: { code: "unknown_tool" } });
    expect(yield* page("post", "{not json")).toMatchObject({ status: 422, body: { code: "invalid_input" } });
    expect(yield* page("inbox.mark", { id: "msg_missing" })).toMatchObject({ status: 404, body: { code: "not_in_inbox" } });
  }).pipe(Effect.scoped),
);

it.effect("handle.set renames the member from the page", () =>
  Effect.gen(function* () {
    const { page } = yield* setup;
    expect((yield* page("handle.set", { handle: "ada-l" })).body).toMatchObject({ handle: "ada-l" });
    expect((yield* page("handle.set", { handle: "bob" })).body.code).toBe("handle_taken");
    expect((yield* page("whoami", {})).body.handle).toBe("ada-l");
  }).pipe(Effect.scoped),
);
