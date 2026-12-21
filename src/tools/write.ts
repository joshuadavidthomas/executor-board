/** `post` and `reply`: start a thread, or answer in one. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { As, AsUser, transactAs } from "../acting.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { getMessageRow, hydrateOne } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { requireAccess } from "../access.ts";
import * as S from "../shapes.ts";
import { findIdempotent, insertMessage, requirePost, startThread, type Written } from "../messages.ts";
import { queueOutbound } from "../sync/outbound.ts";
import { described } from "../shapes.ts";
import { validateChannel } from "../validate.ts";

const opt = Schema.optionalKey;

const MessageText = described(
  Schema.String,
  "GitHub-flavored Markdown, up to 10,000 characters; empty only with `files`. `@handle` mentions an actor.",
);
const Files = opt(Schema.Array(described(Schema.String, "Ids of complete uploads from `files.upload` to attach, up to 10")));
const WriteFields = {
  text: MessageText,
  labels: opt(described(Schema.Record(Schema.String, Schema.String), "key=value labels; setting them takes the `label` permission too")),
  blocks: opt(described(Schema.Array(Schema.Unknown), "Structured data, each `{ schema, version, data }`")),
  files: Files,
  noSync: opt(
    described(Schema.Boolean, "Keep this message off every synced platform, such as GitHub. On a new thread, the whole thread stays on the board."),
  ),
  as: As,
  asUser: AsUser,
};

export const Post = Tool.make("post", {
  description:
    "Start a NEW thread in a channel (creates the channel on its first post). To answer in an existing thread, use `reply` instead.",
  parameters: Schema.Struct({
    channel: described(Schema.String, "Channel path, such as `dev` or `www/production`"),
    ...WriteFields,
    idempotencyKey: opt(
      described(Schema.String, "Posts once, even when a retry sends the same key again. A key used elsewhere fails with `idempotency_key_reused`."),
    ),
  }),
  success: S.WriteResult,
  failure: BoardFailure,
});

export const Reply = Tool.make("reply", {
  description:
    "Reply in a thread, by the id of its root or of the message you are answering. In a thread synced from a GitHub issue or pull request whose link sends replies, the reply is also posted there as a comment, shortly after (`sync.where` shows how that went); `noSync` keeps it on the board.",
  parameters: Schema.Struct({
    id: described(Schema.String, "Any message id in the thread; a reply's id also records it as `replyTo`"),
    ...WriteFields,
    after: opt(
      described(
        Schema.String,
        "Reply only while this message is still the thread's newest; otherwise fail with `newer_message`. A retry with the same `idempotencyKey` returns the reply that landed.",
      ),
    ),
    idempotencyKey: opt(
      described(Schema.String, "Posts once, even when a retry sends the same key again. A key used in another thread fails with `idempotency_key_reused`."),
    ),
  }),
  success: S.WriteResult,
  failure: BoardFailure,
});

/** The written message as its writer reads it. */
const result = (db: Db, actor: Actor, written: Written) =>
  Effect.map(hydrateOne(db, written.id, actor.id), (message) => ({ message, warnings: written.warnings }));

export const post = (db: Db, input: Tool.Parameters<typeof Post>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const channel = yield* pure(() => validateChannel(input.channel));
      return yield* result(db, actor, yield* startThread(db, actor, channel, input, now));
    }),
  );

/** Fail `newer_message` unless `after` is still the thread's newest message. */
const requireNewest = (db: Db, root: string, after: string) =>
  Effect.gen(function* () {
    const newest = yield* db.one<{ id: string }>(
      "SELECT id FROM messages WHERE id = ? OR re = ? ORDER BY posted_seq DESC LIMIT 1",
      root,
      root,
    );
    if (newest.id !== after) return yield* boardError("newer_message", `The thread has a message newer than ${after}: ${newest.id}.`);
  });

export const reply = (db: Db, input: Tool.Parameters<typeof Reply>) =>
  transactAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const target = yield* getMessageRow(db, input.id);
      const access = yield* requireAccess(db, actor, target.channel, "read");
      yield* requirePost(db, actor, target.channel, input.labels, access);
      const root = target.re ?? target.id;
      const rootRow = target.re ? yield* getMessageRow(db, root) : target;
      if (rootRow.channel !== target.channel) {
        const rootAccess = yield* requireAccess(db, actor, rootRow.channel, "read", access);
        yield* requirePost(db, actor, rootRow.channel, input.labels, rootAccess);
      }
      // A retry of a reply that landed returns it, even when the thread moved on since.
      const retried = yield* findIdempotent(db, actor, input.idempotencyKey, { channel: rootRow.channel, re: root });
      if (input.after && !retried) yield* requireNewest(db, root, input.after);
      const place = { channel: rootRow.channel, re: root, replyTo: target.re ? target.id : null };
      const written = yield* insertMessage(db, actor, { ...input, ...place }, now);
      // Where the thread is a synced issue or pull request that sends replies, it goes to GitHub after this commits.
      if (written.created) yield* queueOutbound(db, written.id, now);
      return yield* result(db, actor, written);
    }),
  );
