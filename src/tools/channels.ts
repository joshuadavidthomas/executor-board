/** `channels.list`, `channels.create`, `channels.removal` and `channels.remove` (page-only). */
import { Effect, FileSystem, Schema } from "effect";
import { Tool } from "effect/ai";
import { As, AsUser, readAs, transactAs, transactAsPage } from "../acting.ts";
import { can, canManageScope, covers, isBoardOwner, isPrivate, loadAccess, requireAccess, type Access } from "../access.ts";
import type { Db } from "../db.ts";
import { planRemoval, purgeChannel, requireUnprotected } from "../channel-remove.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { removeParts } from "../files-io.ts";
import { appendEvent, encodeCursor } from "../log.ts";
import { channelSelector } from "../selectors.ts";
import * as S from "../shapes.ts";
import { ChannelRemoval, ChannelRemoved } from "../shapes/files.ts";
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
    "Create an empty channel so people can find or follow it before its first post. Needs `read` and `post` there. With `private: true` (page-only; requires a board owner/admin with `manage` on `/`), only you (and whoever you grant access) can see it; fails with `channel_exists` if it or a child already exists, or `channel_granted` if another grant already reaches it.",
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

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

const createPrivateChannel = (db: Db, rawPath: string) =>
  transactAsPage(db, "create a private channel", (actor, now) =>
    Effect.gen(function* () {
      const path = yield* pure(() => validateChannel(rawPath));
      const access = yield* loadAccess(db, actor);
      if (!isBoardOwner(access) || !canManageScope(access, "/")) {
        return yield* boardError("forbidden", "Only a board owner or admin can create a private channel.");
      }
      const existing = yield* db.first<{ path: string }>(
        "SELECT path FROM channels WHERE path = ? OR path LIKE ? ESCAPE '\\' LIMIT 1",
        path,
        `${escapeLike(path)}/%`,
      );
      if (existing) {
        return yield* boardError(
          "channel_exists",
          existing.path === path ? `Channel #${path} already exists.` : `A channel under #${path} (#${existing.path}) already exists.`,
        );
      }
      const grants = yield* db.all<{ principal: string; scope: string; permission: string }>(
        "SELECT principal, scope, permission FROM grants",
      );
      const reaching = grants.find(
        (g) =>
          g.principal !== actor.principal &&
          covers(g.scope, path) &&
          !(g.scope === "/" && (g.permission === "all" || g.permission === "manage")),
      );
      if (reaching) {
        return yield* boardError(
          "channel_granted",
          `Another grant on ${reaching.scope} already reaches #${path}, so making it private wouldn't keep everyone else out.`,
        );
      }
      yield* requireAccess(db, actor, path, "read", access);
      yield* requireAccess(db, actor, path, "post", access);
      yield* db.run("INSERT INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", path, actor.id, now);
      yield* appendEvent(db, { type: "channel.created", actor, channel: path }, now);
      yield* makePrivate(db, actor, path, now);
      return { path, threads: 0, private: true };
    }),
  );

export const createChannel = (db: Db, input: Tool.Parameters<typeof CreateChannel>) =>
  input.private
    ? createPrivateChannel(db, input.path)
    : transactAs(db, input, (actor, now) =>
        Effect.gen(function* () {
          const path = yield* pure(() => validateChannel(input.path));
          const access = yield* requireAccess(db, actor, path, "read");
          yield* requireAccess(db, actor, path, "post", access);
          const created =
            (yield* db.changed("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", path, actor.id, now)) > 0;
          if (created) yield* appendEvent(db, { type: "channel.created", actor, channel: path }, now);
          const { threads } = yield* db.one<{ threads: number }>(
            "SELECT COUNT(*) AS threads FROM messages WHERE channel = ? AND re IS NULL",
            path,
          );
          return { path, threads, ...(isPrivate(yield* loadAccess(db, actor), path) ? { private: true } : {}) };
        }),
      );

const ChannelInput = Schema.Struct({ channel: Schema.String.annotate({ description: "The channel's path, such as `dev` or `www/old`" }) });

export const PlanRemoval = Tool.make("channels.removal", {
  description:
    "What removing a channel would take with it (every channel under it, its live threads and messages, its tasks open or finished, its files) and what protects it until settled (`protected`: a GitHub repository syncing into it, an open task elsewhere waiting on an unfinished one in it, a channel under it you don't manage). Takes `manage` there. Removing is `channels.remove`, on the board's page.",
  parameters: ChannelInput,
  success: ChannelRemoval,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

/** The channel's path, if it exists and the actor manages it; only managers learn whether it exists. */
const managedChannel = (db: Db, access: Access, raw: string) =>
  Effect.gen(function* () {
    const path = yield* pure(() => validateChannel(raw));
    if (!can(access, path, "manage")) {
      return yield* boardError("forbidden", `You can't manage #${path}. Ask someone who manages it for access.`);
    }
    if (!(yield* db.first("SELECT 1 FROM channels WHERE path = ?", path))) {
      return yield* boardError("channel_not_found", `No channel #${path}. channels.list shows the channels you can read.`);
    }
    return path;
  });

export const planChannelRemoval = (db: Db, input: Tool.Parameters<typeof PlanRemoval>) =>
  readAs(db, {}, (actor) =>
    Effect.gen(function* () {
      const access = yield* loadAccess(db, actor);
      return yield* planRemoval(db, access, yield* managedChannel(db, access, input.channel));
    }),
  );

export const RemoveChannel = Tool.make("channels.remove", {
  description:
    "Remove a channel for good, with everything in it and every channel under it: messages, tasks open or finished (claims and all), files, inbox items, follows, and the grants, privacy and policies set on exactly those channels (grants on a subtree such as `www/` or on `/` stay). Takes `manage` there and on each channel under it (`channel_has_children` otherwise). Only on the board's page, after a person has seen `channels.removal`; agents get `page_only`. Refused while a GitHub repository syncs into one of them (`channel_synced`: unlink it first) or an open task elsewhere waits on an unfinished one in them (`task_dependents`). Logs `channel.removed` for each channel. A channel with the same path can be created again afterwards, and starts empty.",
  parameters: ChannelInput,
  success: ChannelRemoved,
  failure: BoardFailure,
});

/** Remove the channel and those under it, deepest first, in one transaction; then their attachments' bytes. */
export const removeChannel = (db: Db, fs: FileSystem.FileSystem, input: Tool.Parameters<typeof RemoveChannel>) =>
  Effect.gen(function* () {
    const done = yield* transactAsPage(db, "remove channels", (actor, now) =>
      Effect.gen(function* () {
        const access = yield* loadAccess(db, actor);
        const path = yield* managedChannel(db, access, input.channel);
        const plan = yield* planRemoval(db, access, path);
        yield* requireUnprotected(plan);
        const removed = { threads: 0, messages: 0, tasks: 0, files: 0 };
        const parts: string[] = [];
        let seq = 0;
        for (const channel of [...plan.children].reverse().concat(path)) {
          const one = yield* purgeChannel(db, channel);
          for (const key of Object.keys(removed) as (keyof typeof removed)[]) removed[key] += one.removed[key];
          parts.push(...one.parts);
          seq = yield* appendEvent(db, { type: "channel.removed", actor, channel, payload: { path: channel, ...one.removed } }, now);
        }
        return { out: { path, channels: [path, ...plan.children], removed, cursor: encodeCursor(seq) }, parts };
      }),
    );
    yield* removeParts(fs, done.parts);
    return done.out;
  });
