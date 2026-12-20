/**
 * Who is calling and how the call reached the app.
 *
 * - Who: `Session.current`, the signed-in Executor member. Their user id is
 *   the board principal `user:<id>`.
 * - How: the host-written `x-executor-call` header. `kind` is `request` for a
 *   person at the app's own address (the page), `tool` or `mcp` for an agent
 *   through Executor's gateway, `internal` for Executor itself. Only the host
 *   writes it (it deletes any such header from the incoming request), so a
 *   caller can't claim to be the page. `apps` exports the header's name but
 *   no reader, so this reads it directly. A request without the header (a
 *   host that doesn't send it, or `apps/testing`'s `callTool`) is treated as
 *   an agent: the stricter rules apply.
 */
import { Session } from "apps";
import { CALL_HEADER } from "apps/contract";
import { Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { boardError, type BoardError } from "./errors.ts";

const CallHeader = Schema.Struct({
  kind: Schema.Literals(["tool", "mcp", "request", "internal"]),
  via: Schema.String,
});
const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(CallHeader));

export type CallKind = typeof CallHeader.Type.kind | "unknown";
export type OrgRole = "owner" | "admin" | "member";

export interface Caller {
  readonly userId: string;
  readonly name: string | undefined;
  readonly email: string | undefined;
  /** The caller's role in the Executor organization, where the host gives one. */
  readonly role: OrgRole | undefined;
  readonly kind: CallKind;
}

/** How the current request reached the app. */
export const callKind: Effect.Effect<CallKind> = Effect.map(
  Effect.serviceOption(HttpServerRequest.HttpServerRequest),
  (request) => {
    const header = Option.isSome(request) ? request.value.headers[CALL_HEADER] : undefined;
    if (header === undefined) return "unknown";
    return Option.match(decodeCall(header), { onNone: () => "unknown" as const, onSome: (call) => call.kind });
  },
);

/** The signed-in member making this request; `not_signed_in` in background work. */
export const currentCaller: Effect.Effect<Caller, BoardError> = Effect.gen(function* () {
  const session = yield* Session.current.pipe(
    Effect.mapError((error) => boardError("not_signed_in", `The board needs a signed-in member: ${error.message}`)),
  );
  return {
    userId: session.user.id,
    name: session.user.name,
    email: session.user.email,
    role: session.role,
    kind: yield* callKind,
  };
});

/** The person on the board's own page, rather than an agent. */
export const isPage = (caller: Caller) => caller.kind === "request";
