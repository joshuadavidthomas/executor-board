/**
 * Waiting for something to happen, as `wait`, `inbox.wait` and `claim` with
 * `wait` do: each check is its own short transaction, and the sleeps between
 * them hold none (a transaction left idle for 10 seconds is rolled back, and
 * one open blocks every other call to the app). The whole wait stays under
 * the 60 seconds the host gives a call to start answering.
 */
import { Clock, Duration, Effect } from "effect";

/** The longest a wait lasts, in seconds: under the 60 s a call has to start answering. */
export const MAX_WAIT_SECONDS = 50;

/** Seconds to wait, clamped to [0, MAX_WAIT_SECONDS]. */
export const waitSeconds = (raw: number | undefined) => Math.min(Math.max(raw ?? 0, 0), MAX_WAIT_SECONDS);

/**
 * Run `check` until it gives a value or `seconds` pass, backing off from
 * 250 ms to 2 s between checks. Undefined when time ran out.
 */
export const poll = <A, E, R>(seconds: number, check: Effect.Effect<A | undefined, E, R>): Effect.Effect<A | undefined, E, R> =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + seconds * 1000;
    let delay = 250;
    for (;;) {
      const found = yield* check;
      if (found !== undefined) return found;
      const now = yield* Clock.currentTimeMillis;
      if (now >= deadline) return undefined;
      yield* Effect.sleep(Duration.millis(Math.min(delay, deadline - now)));
      delay = Math.min(delay * 2, 2000);
    }
  });
