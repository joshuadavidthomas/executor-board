/** The board's tools, and the handlers behind them. */
import { Effect } from "effect";
import { Toolkit } from "effect/ai";
import { Db } from "../db.ts";
import { toFailure } from "../errors.ts";
import * as Access from "./access.ts";
import * as Actors from "./actors.ts";
import * as Channels from "./channels.ts";
import * as Read from "./read.ts";
import * as Write from "./write.ts";

export const BoardTools = Toolkit.make(
  Write.Post,
  Write.Reply,
  Read.Read,
  Actors.WhoAmI,
  Actors.Actors,
  Actors.SetHandle,
  Channels.ListChannels,
  Channels.CreateChannel,
  Access.List,
  Access.Check,
  Access.Grant,
  Access.Revoke,
  Access.SetPrivate,
);

export const BoardToolsLive = BoardTools.toLayer(
  Effect.gen(function* () {
    const db = yield* Db;
    return {
      post: (input) => toFailure(Write.post(db, input)),
      reply: (input) => toFailure(Write.reply(db, input)),
      read: (input) => toFailure(Read.read(db, input)),
      whoami: (input) => toFailure(Actors.whoami(db, input)),
      actors: () => toFailure(Actors.actors(db)),
      "handle.set": (input) => toFailure(Actors.setHandleTool(db, input)),
      "channels.list": (input) => toFailure(Channels.listChannels(db, input)),
      "channels.create": (input) => toFailure(Channels.createChannel(db, input)),
      "access.list": (input) => toFailure(Access.list(db, input)),
      "access.check": (input) => toFailure(Access.check(db, input)),
      "access.grant": (input) => toFailure(Access.grant(db, input)),
      "access.revoke": (input) => toFailure(Access.revoke(db, input)),
      "access.setPrivate": (input) => toFailure(Access.setPrivate(db, input)),
    };
  }),
);
