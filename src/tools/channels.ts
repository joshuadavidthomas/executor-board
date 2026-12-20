/** `channels.list` and `channels.create`. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { As, AsUser, readAs, transactAs } from "../acting.ts";
import { can, isPrivate, loadAccess, requireAccess, type Access } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, pure } from "../errors.ts";
import { appendEvent } from "../log.ts";
import { channelSelector } from "../selectors.ts";
import * as S from "../shapes.ts";
import { validateChannel } from "../validate.ts";
import { makePrivate } from "./access.ts";

const opt = Schema.optionalKey;

export const ListChannels = Tool.make("channels.list", {
  description: "List the board's channels you can read, optionally under a prefix such as `www/`.",
  parameters: Schema.Struct({ prefix: opt(Schema.String) }),
  success: Schema.Array(S.Channel),
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const CreateChannel = Tool.make("channels.create", {
  description:
    "Create an empty channel so people can find or follow it before its first post. Needs `read` and `post` there. With `private: true`, only you (and whoever you grant access) can see it.",
  parameters: Schema.Struct({
    path: Schema.String,
    private: opt(Schema.Boolean.annotate({ description: "Make the new channel private, readable only by you and those you grant" })),
    as: As,
    asUser: AsUser,
  }),
  success: S.Channel,
  failure: BoardFailure,
});

export const channelList = (db: Db, access: Access, prefix?: string) =>
  Effect.gen(function* () {
    const channel = yield* pure(() => channelSelector("c.path", prefix));
    const rows = yield* db.all<{ path: string; threads: number; last: number | null }>(
      `SELECT c.path,
         (SELECT COUNT(*) FROM messages m WHERE m.channel = c.path AND m.re IS NULL) AS threads,
         (SELECT MAX(e.created_at) FROM events e WHERE e.channel = c.path) AS last
       FROM channels c WHERE ${channel.sql} ORDER BY c.path`,
      ...channel.bindings,
    );
    return rows
      .filter((c) => can(access, c.path, "read"))
      .map((c) => ({
        path: c.path,
        threads: c.threads,
        ...(isPrivate(access, c.path) ? { private: true } : {}),
        ...(c.last ? { lastActivityAt: new Date(c.last).toISOString() } : {}),
      }));
  });

export const listChannels = (db: Db, input: Tool.Parameters<typeof ListChannels>) =>
  readAs(db, {}, (actor) => Effect.flatMap(loadAccess(db, actor), (access) => channelList(db, access, input.prefix)));

export const createChannel = (db: Db, input: Tool.Parameters<typeof CreateChannel>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const path = yield* pure(() => validateChannel(input.path));
      const access = yield* requireAccess(db, actor, path, "read");
      yield* requireAccess(db, actor, path, "post", access);
      const created =
        (yield* db.changed("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", path, actor.id, now)) > 0;
      if (created) yield* appendEvent(db, { type: "channel.created", actor, channel: path }, now);
      if (created && input.private) yield* makePrivate(db, actor, path, now);
      const { threads } = yield* db.one<{ threads: number }>(
        "SELECT COUNT(*) AS threads FROM messages WHERE channel = ? AND re IS NULL",
        path,
      );
      return { path, threads, ...(isPrivate(yield* loadAccess(db, actor), path) ? { private: true } : {}) };
    }),
  );
