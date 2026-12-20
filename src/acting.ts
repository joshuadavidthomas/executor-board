/**
 * Who a call acts as: the one place the board decides it.
 *
 * Vercel Board's rule (actors, "Name a profile through Vercel MCP"): an agent
 * names who it writes as on every write. With `as` it writes as that profile
 * of its member; with `asUser: true` it writes as the member; with neither,
 * the write fails with `profile_required` before anything is written, so an
 * agent that leaves out its name can't post as you. Reads need no name.
 *
 * The board's own page (`kind: "request"`) is the member: it writes as them
 * and takes neither field. Actions only a person may take (approvals, access
 * changes, removing a channel) are `requirePage`: an agent gets `page_only`.
 */
import { Clock, Effect, Schema } from "effect";
import { currentCaller, isPage, type Caller } from "./caller.ts";
import type { Db } from "./db.ts";
import { boardError, pure, type BoardError } from "./errors.ts";
import { normalizeProfile } from "./handles.ts";
import { describeActor, ensureActor, type Actor } from "./identity.ts";

/** A profile name in a tool's input: checked by the input's schema, so a bad one writes nothing. */
const ProfileName = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9-]{0,31}$/)));

export const As = Schema.optionalKey(
  ProfileName.annotate({
    description:
      "Write as this profile of yours, such as `fixer-1`, shown as `fixer-1 via <you>`. Agents name a profile (or pass `asUser`) on every write; give parallel agents their own.",
  }),
);
export const AsUser = Schema.optionalKey(
  Schema.Boolean.annotate({ description: "Write as yourself, the member, instead of a profile. Agents pass `as` or this on every write." }),
);
export const ReadAsField = Schema.optionalKey(
  ProfileName.annotate({ description: "Read as this profile of yours: its mentions and what it may see. Omit to read as yourself." }),
);

export interface WriteAs {
  readonly as?: string | undefined;
  readonly asUser?: boolean | undefined;
}

/** The profile a write is by, or null for the member, by the rule above. */
export const writerProfile = (caller: Caller, input: WriteAs): Effect.Effect<string | null, BoardError> =>
  Effect.gen(function* () {
    const named = input.as !== undefined && input.as !== "";
    if (isPage(caller)) {
      if (named) return yield* boardError("invalid_as", "The board's page writes as you; profiles are for agents.");
      return null;
    }
    if (named && input.asUser === true) {
      return yield* boardError("invalid_as", "Pass `as` to write as a profile, or `asUser: true` to write as yourself, not both.");
    }
    if (named) return yield* pure(() => normalizeProfile(input.as!));
    if (input.asUser === true) return null;
    return yield* boardError(
      "profile_required",
      "Say who you write as: pass `as` with a profile name, such as `fixer-1`, or `asUser: true` to write as yourself.",
    );
  });

/**
 * Run `work` in one transaction as the caller, or as the profile they name.
 * The caller's actor is recorded first, in the same transaction, so a refused
 * write leaves nothing behind. `work` must not wait on anything but SQL: the
 * host rolls back a transaction that sends nothing for 10 seconds.
 */
export const transactAs = <A, E>(
  db: Db,
  input: WriteAs,
  work: (actor: Actor, now: number) => Effect.Effect<A, E>,
): Effect.Effect<A, E | BoardError> =>
  Effect.gen(function* () {
    const caller = yield* currentCaller;
    const profile = yield* writerProfile(caller, input);
    const now = yield* Clock.currentTimeMillis;
    return yield* db.transaction(Effect.flatMap(ensureActor(db, caller, profile, now), (actor) => work(actor, now)));
  });

/**
 * Run `work` as the caller (or their profile `as`) without writing, in one
 * transaction so it reads one state of the board: other calls' writes wait
 * for it, as they would for a write. `now` is Effect's clock, for leases.
 */
export const readAs = <A, E>(
  db: Db,
  input: { readonly as?: string | undefined },
  work: (actor: Actor, now: number) => Effect.Effect<A, E>,
): Effect.Effect<A, E | BoardError> =>
  Effect.gen(function* () {
    const caller = yield* currentCaller;
    const profile = input.as ? yield* pure(() => normalizeProfile(input.as!)) : null;
    const now = yield* Clock.currentTimeMillis;
    return yield* db.transaction(Effect.flatMap(describeActor(db, caller, profile), (actor) => work(actor, now)));
  });

/** Fail `page_only` unless the call comes from a person on the board's own page. */
export const requirePage = (action: string): Effect.Effect<Caller, BoardError> =>
  Effect.flatMap(currentCaller, (caller) =>
    isPage(caller)
      ? Effect.succeed(caller)
      : Effect.fail(boardError("page_only", `Only a person on the board's page can ${action}; agents can't.`)),
  );

/**
 * Run `work` in one transaction as the member on the board's page. Agents get
 * `page_only` before anything is read; the page takes neither `as` nor `asUser`.
 */
export const transactAsPage = <A, E>(
  db: Db,
  action: string,
  work: (actor: Actor, now: number) => Effect.Effect<A, E>,
): Effect.Effect<A, E | BoardError> => Effect.flatMap(requirePage(action), () => transactAs(db, {}, work));
