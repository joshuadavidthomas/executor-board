/**
 * The board's one error: a stable `code`, such as `revision_conflict`, that
 * agents and the page branch on, and a sentence for people.
 *
 * It is an Error, so pure helpers (validation) may `throw` it and Effect code
 * may `return yield* boardError(...)`. Either way it ends the transaction it
 * happens in, which rolls back. At the edge, `toFailure` turns it into the
 * plain struct an agent receives (an Error would reach it as its message
 * alone; see apps 2 mcp.md, "Failures an agent can act on").
 */
import { Effect, Schema } from "effect";

export class BoardError extends Schema.TaggedError<BoardError>()("BoardError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export const boardError = (code: string, message: string) => new BoardError({ code, message });

/** What a tool's caller receives for a refused call. */
export const BoardFailure = Schema.TaggedStruct("BoardError", {
  code: Schema.String,
  message: Schema.String,
});
export type BoardFailure = typeof BoardFailure.Type;

/** Run a pure helper that may throw a BoardError, as a typed failure. Anything else it throws is a defect. */
export const pure = <A>(f: () => A): Effect.Effect<A, BoardError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (error) {
      return error instanceof BoardError ? Effect.fail(error) : Effect.die(error);
    }
  });

/**
 * The edge of every tool: a BoardError, failed or thrown (a helper called
 * without `pure`), becomes the struct the caller receives. Other defects stay
 * defects.
 */
export const toFailure = <A, R>(effect: Effect.Effect<A, BoardError, R>): Effect.Effect<A, BoardFailure, R> =>
  effect.pipe(
    Effect.catchDefect((defect) => (defect instanceof BoardError ? Effect.fail(defect) : Effect.die(defect))),
    Effect.mapError((error) => BoardFailure.make({ code: error.code, message: error.message })),
  );
