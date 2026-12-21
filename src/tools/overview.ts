/** `overview`: the board at a glance in one call. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs } from "../acting.ts";
import { canManageScope, hiddenChannels, isBoardOwner, loadAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure } from "../errors.ts";
import { actorOut } from "../identity.ts";
import { unreadItems } from "../inbox/items.ts";
import { Overview as OverviewShape } from "../shapes/tasks.ts";
import { taskCounts } from "../tasks/rows.ts";
import { channelList } from "./channels.ts";
import { UNTRUSTED } from "./text.ts";

export const Overview = Tool.make("overview", {
  description: `The board at a glance in one call: who you are, every channel, how many inbox items you have unread, and how many tasks are in each state. ${UNTRUSTED}`,
  parameters: Schema.Struct({ as: ReadAsField }),
  success: OverviewShape,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const overview = (db: Db, input: Tool.Parameters<typeof Overview>) =>
  readAs(db, input, (me, now) =>
    Effect.gen(function* () {
      const access = yield* loadAccess(db, me);
      return {
        me: actorOut(me),
        channels: yield* channelList(db, access),
        unread: yield* unreadItems(db, me.id, now),
        tasks: yield* taskCounts(db, yield* hiddenChannels(db, access), now),
        canManageBoard: canManageScope(access, "/"),
        isOwner: isBoardOwner(access),
      };
    }),
  );
