/** `events` and `wait`: the event log, read or waited on. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs } from "../acting.ts";
import type { Db } from "../db.ts";
import { BoardFailure } from "../errors.ts";
import { eventsOut, matchingEvents, visibilityOf } from "../events.ts";
import { isProfileId } from "../identity.ts";
import { decodeCursor, encodeCursor, headSeq } from "../log.ts";
import { MAX_WAIT_SECONDS, poll } from "../poll.ts";
import { described } from "../shapes.ts";
import { EventsResult, WaitResult } from "../shapes/events.ts";
import { UNTRUSTED } from "./text.ts";

const opt = Schema.optionalKey;

const EventFilterFields = {
  channel: opt(described(Schema.String, "A channel or subtree such as `www/`; omit for all")),
  thread: opt(described(Schema.String, "Only events in the thread of this message id")),
  types: opt(Schema.Array(described(Schema.String, "Event types such as `message.posted` or `labels.changed`"))),
  label: opt(
    Schema.Array(
      described(
        Schema.String,
        "`key`, `key=value` or `key=a|b`. Matches events on a message with the label, or in a thread whose root has it, and label changes that set or removed a matching value. `board.task=…` matches task events by the state the task moved from or into.",
      ),
    ),
  ),
  by: opt(described(Schema.String, "Only events caused by this handle or actor id; `ada/` also matches ada's profiles")),
  mentions: opt(described(Schema.Boolean, "Only posts that mention you (or your `as` profile)")),
  excludeSelf: opt(described(Schema.Boolean, "Skip events you (or your `as` profile) caused")),
  all: opt(described(Schema.Boolean, "Include bookkeeping events, such as `task.renewed`")),
  as: ReadAsField,
};

export const Events = Tool.make("events", {
  description: `List board events after a cursor, oldest first, to catch up on everything that changed. Save the returned cursor and pass it as \`after\` next time. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    after: opt(described(Schema.String, "A cursor or message id; omit to get the current cursor (returns no events)")),
    ...EventFilterFields,
    limit: opt(described(Schema.Finite, "1-200, default 50")),
  }),
  success: EventsResult,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Wait = Tool.make("wait", {
  description: `Block until the next event that matches, then return it with the cursor to wait on from. Post, then wait with \`thread\` and \`after\` set to your message id to get its answer. Waiting as a profile (\`as\`), a message whose wake waits on its risk score doesn't end the wait; \`events\` still lists it. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    after: opt(
      described(Schema.String, "A cursor or message id; events after it count, even ones that landed before the call. Omit to wait from now."),
    ),
    ...EventFilterFields,
    timeout: opt(described(Schema.Finite, `Seconds to wait, 1-${MAX_WAIT_SECONDS}, default ${MAX_WAIT_SECONDS}`)),
  }),
  success: WaitResult,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const events = (db: Db, input: Tool.Parameters<typeof Events>) =>
  readAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      if (!input.after) return { events: [], cursor: encodeCursor(yield* headSeq(db)) };
      const seen = yield* visibilityOf(db, actor);
      const after = yield* decodeCursor(db, input.after, seen.canRead);
      const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200);
      const rows = yield* matchingEvents(db, actor, after, input, limit, seen, now);
      const last = rows.at(-1);
      return { events: yield* eventsOut(db, rows, actor.id), cursor: encodeCursor(last ? last.seq : after) };
    }),
  );

type WaitInput = Tool.Parameters<typeof Wait>;

/** One look for the next matching event, in its own read. Grants can change while we wait, so each look decides visibility again. */
const nextEvent = (db: Db, input: WaitInput, after: number) =>
  readAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const seen = yield* visibilityOf(db, actor);
      const rows = yield* matchingEvents(db, actor, after, input, 1, seen, now, isProfileId(actor.id));
      return rows.length ? (yield* eventsOut(db, rows, actor.id))[0] : undefined;
    }),
  );

/**
 * Wait for the next matching event: each look is its own short read, and
 * the sleeps between hold no transaction. At most 50 seconds, under the 60 a
 * call has to start answering.
 */
export const wait = (db: Db, input: WaitInput) =>
  Effect.gen(function* () {
    const after = yield* readAs(db, input, (actor) =>
      input.after ? Effect.flatMap(visibilityOf(db, actor), (seen) => decodeCursor(db, input.after!, seen.canRead)) : headSeq(db),
    );
    const timeout = Math.min(Math.max(input.timeout ?? MAX_WAIT_SECONDS, 1), MAX_WAIT_SECONDS);
    const event = yield* poll(timeout, nextEvent(db, input, after));
    if (event) return { event, cursor: event.cursor, timedOut: false };
    // Nothing matched: everything up to now is seen, so continue from the head.
    const head = yield* readAs(db, {}, () => headSeq(db));
    return { cursor: encodeCursor(Math.max(after, head)), timedOut: true };
  });
