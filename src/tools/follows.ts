/** `inbox.follow`, `inbox.unfollow`, `inbox.follows`: what reaches your inbox without a mention. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs, transactAs, type WriteAs } from "../acting.ts";
import { can, loadAccess, requireAccess } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure, type BoardError } from "../errors.ts";
import { getMessageRow, hydrate, messageRows } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { followRow, type FollowKind } from "../inbox/deliver.ts";
import { described } from "../shapes.ts";
import { Followed, Follows } from "../shapes/inbox.ts";
import { validateChannel } from "../validate.ts";
import { WriteAsFields } from "./task-fields.ts";

const opt = Schema.optionalKey;

const FollowTarget = Schema.Struct({
  channel: opt(described(Schema.String, "A channel such as `incidents`, or a subtree such as `www/`")),
  thread: opt(described(Schema.String, "Any message id in the thread")),
  ...WriteAsFields,
});

export const Follow = Tool.make("inbox.follow", {
  description:
    "Follow a channel (each new thread and reply in it reaches your inbox from now on) or a thread (its new messages reach your inbox). Needs `read` in the channel, or for a subtree such as `www/`, in `www`.",
  parameters: FollowTarget,
  success: Followed,
  failure: BoardFailure,
});

export const Unfollow = Tool.make("inbox.unfollow", {
  description:
    "Stop following a channel or thread. An unfollowed thread stays quiet, even in a followed channel, until you post in it or are mentioned again.",
  parameters: FollowTarget,
  success: Followed,
  failure: BoardFailure,
});

export const List = Tool.make("inbox.follows", {
  description: "List what you follow: channels, then threads with the one you followed last first, and why you follow each.",
  parameters: Schema.Struct({ as: ReadAsField }),
  success: Follows,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

type Target = { channel?: string | undefined; thread?: string | undefined };

const followTarget = (db: Db, input: Target): Effect.Effect<{ kind: FollowKind; target: string }, BoardError> =>
  Effect.gen(function* () {
    if (!input.channel === !input.thread) return yield* boardError("invalid_input", "Give either `channel` or `thread`.");
    if (input.channel) {
      const subtree = input.channel.endsWith("/");
      const path = yield* pure(() => validateChannel(subtree ? input.channel!.slice(0, -1) : input.channel!));
      return { kind: "channel" as const, target: subtree ? `${path}/` : path };
    }
    const msg = yield* getMessageRow(db, input.thread!);
    return { kind: "thread" as const, target: msg.re ?? msg.id };
  });

/** Following or unfollowing takes `read`: in the thread's channel, the channel, or a subtree's base (`www` for `www/`). */
const requireFollowAccess = (db: Db, actor: Actor, kind: FollowKind, target: string) =>
  Effect.gen(function* () {
    const channel = kind === "thread" ? (yield* getMessageRow(db, target)).channel : target.replace(/\/$/, "");
    yield* requireAccess(db, actor, channel, "read");
  });

/** Change how you follow a channel or thread you can read, inside one transaction; returns what changed. */
const withFollowTarget = (
  db: Db,
  input: Target & WriteAs,
  work: (actor: Actor, kind: FollowKind, target: string, now: number) => Effect.Effect<void>,
) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const { kind, target } = yield* followTarget(db, input);
      yield* requireFollowAccess(db, actor, kind, target);
      yield* work(actor, kind, target, now);
      return { kind, target };
    }),
  );

export const follow = (db: Db, input: Tool.Parameters<typeof Follow>) =>
  withFollowTarget(db, input, (actor, kind, target, now) => followRow(db, actor.id, kind, target, "asked", now));

export const unfollow = (db: Db, input: Tool.Parameters<typeof Unfollow>) =>
  withFollowTarget(db, input, (actor, kind, target, now) =>
    kind === "channel"
      ? db.run("DELETE FROM follows WHERE actor = ? AND kind = 'channel' AND target = ?", actor.id, target)
      : db.run(
          `INSERT INTO follows (actor, kind, target, how, muted, created_at) VALUES (?, 'thread', ?, 'asked', 1, ?)
           ON CONFLICT (actor, kind, target) DO UPDATE SET muted = 1`,
          actor.id,
          target,
          now,
        ),
  );

export const follows = (db: Db, input: Tool.Parameters<typeof List>) =>
  readAs(db, input, (me) =>
    Effect.gen(function* () {
      const access = yield* loadAccess(db, me);
      const rows = yield* db.all<{ kind: string; target: string; how: string; created_at: number }>(
        "SELECT kind, target, how, created_at FROM follows WHERE actor = ? AND muted = 0 ORDER BY kind, created_at DESC",
        me.id,
      );
      // Only what the actor can read now: a thread by its channel, a subtree by its base.
      const threadIds = JSON.stringify(rows.filter((r) => r.kind === "thread").map((t) => t.target));
      const rootRows = (yield* messageRows(db, "id IN (SELECT value FROM json_each(?))", threadIds)).filter((m) => can(access, m.channel, "read"));
      const roots = new Map((yield* hydrate(db, rootRows, me.id)).map((m) => [m.id, m]));
      const since = (at: number) => new Date(at).toISOString();
      return {
        channels: rows
          .filter((r) => r.kind === "channel" && can(access, r.target.replace(/\/$/, ""), "read"))
          .map((r) => ({ channel: r.target, since: since(r.created_at) })),
        threads: rows
          .filter((r) => r.kind === "thread" && roots.has(r.target))
          .map((r) => ({ thread: r.target, how: r.how, since: since(r.created_at), root: roots.get(r.target)! })),
      };
    }),
  );
