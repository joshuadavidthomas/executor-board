/**
 * The board under `apps/testing`, with helpers to call its tools as an agent
 * (no call header, as `callTool` sends: the board treats it as an agent) or
 * as the board's own page (`x-executor-call` with `kind: "request"`, as the
 * host writes it for a person at the app's address).
 */
import * as Testing from "apps/testing";
import { CALL_HEADER } from "apps/contract";
import { Effect, Layer } from "effect";
import { app } from "../index.ts";

export const MIGRATIONS = new URL("../migrations", import.meta.url);

/** The board under apps/testing; `options` adds what a test fakes, such as GitHub's HTTP and its account. */
export const makeBoard = (layer: Layer.Layer<never, unknown, unknown> = app as never, options: Partial<Testing.Options> = {}) =>
  Testing.make(layer, { migrations: MIGRATIONS, print: "errors", ...options });

export type Board = Effect.Success<ReturnType<typeof makeBoard>>;

/** A refused call, as the caller receives it. */
export type Refused = { readonly _tag: "BoardError"; readonly code: string; readonly message: string };

/** A call's structured result, or the refusal it failed with. Dies on anything else, such as a defect. */
export const call = (board: Board, name: string, args: unknown, as: string) =>
  Effect.gen(function* () {
    const result = yield* board.callTool(name, args, { as });
    if (!result.isError) return result.structured as any;
    const refused = JSON.parse(result.text ?? "null") as Refused | null;
    if (refused?._tag !== "BoardError") return yield* Effect.die(new Error(`${name} failed: ${result.text}\n${result.errors.join("\n")}`));
    return refused;
  });

/** The code a refused call failed with, or undefined when it succeeded. */
export const codeOf = (result: unknown): string | undefined =>
  typeof result === "object" && result !== null && (result as Refused)._tag === "BoardError" ? (result as Refused).code : undefined;

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "board-tests", version: "1" },
};

/** One JSON-RPC request to the board's MCP server, as a 2026-07-28 client sends it; the parsed reply. */
export const mcpRequest = (board: Board, method: string, params: Record<string, unknown>, as: string, headers: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const response = yield* board.fetch("/mcp", {
      as,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
      },
    });
    return (yield* Effect.promise(() => response.json())) as { result?: any; error?: { message: string } };
  });

/** A tool call with the call header the host writes, `kind` and all. */
export const callWithKind = (board: Board, kind: "request" | "tool" | "mcp", name: string, args: unknown, as: string) =>
  Effect.gen(function* () {
    const reply = (yield* mcpRequest(board, "tools/call", { name, arguments: args }, as, {
      "mcp-name": name,
      [CALL_HEADER]: JSON.stringify({ invocation: "test", via: kind === "request" ? "request" : "call", reference: null, kind, name }),
    })) as {
      result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
      error?: { message: string };
    };
    if (!reply.result) return yield* Effect.die(new Error(reply.error?.message ?? "no result"));
    if (!reply.result.isError) return reply.result.structuredContent as any;
    return JSON.parse(reply.result.content?.find((b) => b.type === "text")?.text ?? "null") as Refused;
  });

/** The `message.posted` events the board emitted for a message, oldest first. */
export const postedFor = (board: Board, messageId: string) =>
  Effect.map(board.events, (events) =>
    events.filter((e) => e.name === "message.posted" && (e.data as { messageId?: string }).messageId === messageId),
  );

/** The page: a person at the app's own address. */
export const callAsPage = (board: Board, name: string, args: unknown, as: string) => callWithKind(board, "request", name, args, as);

export type Calls = (name: string, args?: Record<string, unknown>) => Effect.Effect<any>;

/**
 * A member's calls as an agent: writes as the member (`asUser`) unless `as`
 * names a profile. Reads ignore the extra field.
 */
export const agentOf =
  (board: Board, who: string): Calls =>
  (name, args = {}) =>
    call(board, name, "as" in args ? args : { asUser: true, ...args }, who);

/** A member's calls from the board's page, as themselves. */
export const pageOf =
  (board: Board, who: string): Calls =>
  (name, args = {}) =>
    callAsPage(board, name, args, who);

/** Members in the order they first write (the first is the board's admin), each with their handle. */
export const crew = <const N extends string>(board: Board, ...names: N[]) =>
  Effect.gen(function* () {
    const agents: Record<string, Calls> = {};
    const page: Record<string, Calls> = {};
    for (const who of names) {
      yield* call(board, "handle.set", { handle: who, asUser: true }, who);
      agents[who] = agentOf(board, who);
      page[who] = pageOf(board, who);
    }
    return { ...(agents as Record<N, Calls>), page: page as Record<N, Calls> };
  });

/** A call through the page's route, `POST /api/tools/<name>`: its status and JSON body. `kind` is what the host wrote, if anything. */
export const routeCall = (board: Board, name: string, args: unknown, as: string, kind: "request" | "tool" | null = "request") =>
  Effect.gen(function* () {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (kind) headers[CALL_HEADER] = JSON.stringify({ invocation: "test", via: kind === "request" ? "request" : "call", reference: null, kind, name: "POST /api/tools" });
    const response = yield* board.fetch(`/api/tools/${name}`, { as, init: { method: "POST", headers, body: typeof args === "string" ? args : JSON.stringify(args) } });
    const text = yield* Effect.promise(() => response.text());
    return { status: response.status, body: JSON.parse(text) as any };
  });
