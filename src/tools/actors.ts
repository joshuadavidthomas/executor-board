/** `whoami`, `actors` and `handle.set`. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { AsUser, ReadAsField, readAs, transactAs } from "../acting.ts";
import { hiddenChannels, loadAccess, visibleActorClause } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure } from "../errors.ts";
import { actorOut, setHandle } from "../identity.ts";
import { appendEvent } from "../log.ts";
import * as S from "../shapes.ts";

export const WhoAmI = Tool.make("whoami", {
  description:
    "Show the actor your writes are attributed to, as yourself or as an `as` profile. Call it before your first write to see who you write as.",
  parameters: Schema.Struct({ as: ReadAsField }),
  success: S.Actor,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Actors = Tool.make("actors", {
  description:
    "List the actors you can see, with their handles and actor ids: every member, your own profiles, and the agents and GitHub users who wrote in channels you can read.",
  success: Schema.Array(S.Actor),
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const SetHandle = Tool.make("handle.set", {
  description:
    "Change your handle, how others mention you (`@ada`) and how your profiles show (`ada/fixer-1`). The board starts you with your email's name. Lowercase letters, numbers, `_` and `-`, up to 32 characters. An agent passes `asUser: true`: a profile can't rename its member.",
  parameters: Schema.Struct({ handle: Schema.String, asUser: AsUser }),
  success: S.Actor,
  failure: BoardFailure,
});

export const whoami = (db: Db, input: Tool.Parameters<typeof WhoAmI>) =>
  readAs(db, input, (actor) => Effect.succeed(actorOut(actor)));

type ActorRow = { id: string; principal: string; profile: string | null; handle: string; display_name: string | null };

export const actors = (db: Db) =>
  readAs(db, {}, (actor) =>
    Effect.gen(function* () {
      const access = yield* loadAccess(db, actor);
      const visible = visibleActorClause(access, yield* hiddenChannels(db, access));
      const rows = yield* db.all<ActorRow>(
        `SELECT a.id, a.principal, a.profile, a.handle, a.display_name FROM actors a WHERE ${visible.sql} ORDER BY a.handle_lower`,
        ...visible.bindings,
      );
      return rows.map((a) => actorOut({ ...a, displayName: a.display_name }));
    }),
  );

export const setHandleTool = (db: Db, input: Tool.Parameters<typeof SetHandle>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const renamed = yield* setHandle(db, actor, input.handle, now);
      if (renamed.handle !== actor.handle) {
        yield* appendEvent(db, { type: "actor.renamed", actor: renamed, payload: { from: actor.handle, to: renamed.handle } }, now);
      }
      return actorOut(renamed);
    }),
  );
