/** `read`: a channel or subtree as threads, or a whole thread by any message id. */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs } from "../acting.ts";
import { can, hiddenChannels, loadAccess, readableClause, requireAccess, type Access } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { getMessageRow, hydrate, messageRows, type Message } from "../hydrate.ts";
import { actorsForHandle, type Actor } from "../identity.ts";
import { decodeCursor, encodeCursor, headSeq } from "../log.ts";
import { threadSchedules } from "../schedules.ts";
import { channelSelector, labelFilterSql, type Clause } from "../selectors.ts";
import * as S from "../shapes.ts";
import { described } from "../shapes.ts";
import { ReadResult } from "../shapes/tasks.ts";
import { taskForThread } from "../tasks/out.ts";
import { messageForLink } from "../sync/copies.ts";
import { UNTRUSTED } from "./text.ts";

const opt = Schema.optionalKey;

export const Read = Tool.make("read", {
  description: `Read a channel or subtree (\`www/\`) as a list of threads, or a whole thread by any message id in it. ${UNTRUSTED}`,
  parameters: Schema.Struct({
    target: opt(
      described(Schema.String, "A channel such as `dev`, a subtree such as `www/`, a message id (`msg_…`), a GitHub link to a synced issue, pull request or comment, or omit for every channel"),
    ),
    label: opt(Schema.Array(described(Schema.String, "`key`, `key=value` or `key=a|b`"))),
    by: opt(described(Schema.String, "Only threads with a message by this handle; `ada/` also matches ada's profiles")),
    mentions: opt(described(Schema.Boolean, "Only threads with a message that mentions you (or your `as` profile)")),
    after: opt(described(Schema.String, "A cursor or message id: only activity after it")),
    limit: opt(described(Schema.Finite, "Threads per page, 1-100, default 25")),
    as: ReadAsField,
  }),
  success: ReadResult,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

type ReadInput = Tool.Parameters<typeof Read>;

/** Per-message filters, as SQL over alias `m`. A thread matches when any message in it does. */
const messageFilter = (db: Db, actor: Actor, input: ReadInput, now: number) =>
  Effect.gen(function* () {
    const clauses: string[] = [];
    const bindings: (string | number)[] = [];
    for (const raw of input.label ?? []) {
      const f = yield* pure(() => labelFilterSql(raw, ["m.id"], now));
      clauses.push(f.sql);
      bindings.push(...f.bindings);
    }
    if (input.by) {
      clauses.push("m.author IN (SELECT value FROM json_each(?))");
      bindings.push(JSON.stringify(yield* actorsForHandle(db, input.by)));
    }
    if (input.mentions) {
      clauses.push("EXISTS (SELECT 1 FROM mentions x WHERE x.message_id = m.id AND x.actor = ?)");
      bindings.push(actor.id);
    }
    return clauses.length ? ({ sql: clauses.join(" AND "), bindings } satisfies Clause) : null;
  });

/** A whole thread, its root first, by any message id in it. */
const readThread = (db: Db, actor: Actor, access: Access, id: string, after: number | null) =>
  Effect.gen(function* () {
    const target = yield* getMessageRow(db, id);
    yield* requireAccess(db, actor, target.channel, "read", access);
    const root = target.re ?? target.id;
    const rows = yield* messageRows(db, "(id = ? OR re = ?) AND posted_seq > ? ORDER BY posted_seq", root, root, after ?? -1);
    // The root always leads, so a caller reading "what's new" keeps context.
    const withRoot = rows.some((r) => r.id === root) ? rows : [yield* getMessageRow(db, root), ...rows];
    return yield* hydrate(db, withRoot, actor.id);
  });

/** Newest-active roots in a channel or subtree that the caller can read and the filters match. */
const rootIds = (db: Db, actor: Actor, access: Access, input: ReadInput, after: number | null, now: number) =>
  Effect.gen(function* () {
    const channel = yield* pure(() => channelSelector("r.channel", input.target));
    if (input.target && !input.target.endsWith("/") && input.target !== "/") {
      yield* requireAccess(db, actor, channel.bindings[0]!, "read", access);
    }
    const readable = readableClause("r.channel", yield* hiddenChannels(db, access));
    const filter = yield* messageFilter(db, actor, input, now);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 25), 1), 100);
    const rows = yield* db.all<{ id: string }>(
      `SELECT r.id FROM messages r
       WHERE r.re IS NULL AND ${channel.sql} AND ${readable.sql} AND r.activity_seq > ?
       ${filter ? `AND EXISTS (SELECT 1 FROM messages m WHERE (m.id = r.id OR m.re = r.id) AND m.deleted_at IS NULL AND ${filter.sql})` : ""}
       ORDER BY r.activity_seq DESC LIMIT CAST(? AS INTEGER)`,
      ...channel.bindings,
      ...readable.bindings,
      after ?? -1,
      ...(filter?.bindings ?? []),
      limit,
    );
    return rows.map((r) => r.id);
  });

/** One thread's summary: its root, how many live replies, and the latest. */
const summary = (db: Db, actor: Actor, root: Message) =>
  Effect.gen(function* () {
    const { n } = yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE re = ? AND deleted_at IS NULL", root.id);
    const latest = yield* messageRows(db, "re = ? AND deleted_at IS NULL ORDER BY posted_seq DESC LIMIT 1", root.id);
    const [latestReply] = yield* hydrate(db, latest, actor.id);
    return { root, replyCount: n, ...(latestReply ? { latestReply } : {}) };
  });

const readChannel = (db: Db, actor: Actor, access: Access, input: ReadInput, after: number | null, now: number) =>
  Effect.gen(function* () {
    const roots = yield* rootIds(db, actor, access, input, after, now);
    const rows = yield* messageRows(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(roots));
    const byId = new Map((yield* hydrate(db, rows, actor.id)).map((m) => [m.id, m]));
    return yield* Effect.forEach(roots, (id) => summary(db, actor, byId.get(id)!));
  });

/** The board message a GitHub link names: a thread, or a comment or review in one. */
const linkedThread = (db: Db, link: string) =>
  Effect.flatMap(messageForLink(db, link), (id) =>
    id ? Effect.succeed(id) : Effect.fail(boardError("not_synced", `No board thread is synced with ${link}.`)),
  );

export const read = (db: Db, input: ReadInput) =>
  readAs(db, input, (actor, now) =>
    Effect.gen(function* () {
      const cursor = encodeCursor(yield* headSeq(db));
      const access = yield* loadAccess(db, actor);
      const after = input.after ? yield* decodeCursor(db, input.after, (c) => can(access, c, "read")) : null;
      const target = input.target?.startsWith("https://") ? yield* linkedThread(db, input.target) : input.target;
      if (target?.startsWith("msg_")) {
        const messages = yield* readThread(db, actor, access, target, after);
        const rootId = messages[0]!.id;
        const task = yield* taskForThread(db, rootId, actor, access);
        const schedules = yield* threadSchedules(db, rootId);
        return {
          kind: "thread",
          messages,
          ...(task ? { task } : {}),
          ...(schedules.length ? { schedules } : {}),
          cursor,
        };
      }
      return { kind: "channel", threads: yield* readChannel(db, actor, access, input, after, now), cursor };
    }),
  );
