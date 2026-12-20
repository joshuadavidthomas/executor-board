/**
 * The page's route to the board: `POST /api/tools/<name>` with the tool's
 * input as the JSON body runs that tool through the same handlers the MCP
 * server uses (`BoardToolsLive`), so the page and agents share every rule
 * and nothing is written twice. Who a call acts as is still decided in
 * `acting.ts`, from the host's `x-executor-call` header: a person at the
 * app's address arrives as `kind: "request"`, so page-only actions work here
 * and nowhere an agent reaches.
 *
 * A success answers 200 with the tool's encoded result. A refusal answers
 * `{ _tag: "BoardError", code, message }` with a status by its code
 * (`status.ts`); bad input is `invalid_input` (422), an unknown tool
 * `unknown_tool` (404), and a defect `internal` (500), logged in full.
 *
 * The page's queries refresh by themselves: Executor tells open pages when a
 * call (this route's or an agent's over MCP) wrote to the app's tables.
 */
import { Effect, Exit, Layer, Option, Stream } from "effect";
import { AiError, type Toolkit } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { BoardTools, BoardToolsLive } from "../tools/index.ts";
import { statusOf } from "./status.ts";

export const TOOLS_PATH = "/api/tools";

type Handlers = Toolkit.WithHandler<Toolkit.Tools<typeof BoardTools>>;

const refusal = (code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ _tag: "BoardError", code, message }, { status: statusOf(code) });

const isRefusal = (error: unknown): error is { _tag: "BoardError"; code: string; message: string } =>
  typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "BoardError";

/** What a failed call answers: the board's refusal, bad input, or an internal error. */
const answerFailure = (exit: Exit.Failure<unknown, unknown>, name: string) => {
  const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  const error = failed?._tag === "Fail" ? failed.error : undefined;
  if (isRefusal(error)) return Effect.succeed(refusal(error.code, error.message));
  if (AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError") {
    return Effect.succeed(refusal("invalid_input", `That input doesn't fit \`${name}\`: ${error.reason.description}`));
  }
  return Effect.as(
    Effect.logError(`The page's call to ${name} failed`, exit.cause),
    refusal("internal", "The board hit an unexpected error. Try again; if it keeps happening, tell whoever runs the board."),
  );
};

/** Run the tool `name` with `input`, as the caller, and answer with its result or refusal. */
const callTool = (handlers: Handlers, name: string, input: unknown) =>
  Effect.gen(function* () {
    if (!Object.hasOwn(handlers.tools, name)) return refusal("unknown_tool", `The board has no tool named \`${name}\`.`);
    const exit = yield* handlers.handle(name as keyof typeof handlers.tools, input as never).pipe(
      Effect.flatMap((results) => Stream.runLast(Stream.filter(results, (result) => !result.preliminary))),
      Effect.exit,
    );
    if (Exit.isFailure(exit)) return yield* answerFailure(exit, name);
    return Option.match(exit.value, {
      onNone: () => refusal("internal", `\`${name}\` returned nothing.`),
      onSome: (result) => HttpServerResponse.jsonUnsafe(result.encodedResult),
    });
  });

const route = (handlers: Handlers) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const name = (yield* HttpRouter.params).name ?? "";
    const body = yield* Effect.option(request.json);
    if (Option.isNone(body)) return refusal("invalid_input", "Send the tool's input as a JSON object.");
    return yield* callTool(handlers, name, body.value);
  });

/** The route, with the board's tool handlers built as the MCP server builds them. */
export const ToolsRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const handlers = yield* BoardTools;
    yield* router.add("POST", `${TOOLS_PATH}/:name`, route(handlers));
  }),
).pipe(Layer.provide(BoardToolsLive));
