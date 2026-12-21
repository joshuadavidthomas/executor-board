/**
 * `message.posted`: the event the board's MCP server announces for every new
 * root and reply, so an agent can subscribe to a channel or thread, end its
 * turn, and wake on new activity. Like Board's own MCP events, the payload is
 * a pointer: read the message with `read`.
 *
 * Executor delivers an event to every matching subscription without asking
 * the app, so who an event goes to is decided here, once, as the message is
 * written (or as its score releases it):
 *
 * - **Untrusted GitHub content doesn't emit**, so it wakes no agent. Members
 *   still read it with `read` and `events`.
 * - **A message whose wake waits on its risk score doesn't emit yet.** The
 *   score that releases it emits it (risk/score.ts).
 * - **A public channel's message is one event for everyone** who may use the
 *   app, with the message id as its id.
 * - **A private channel's message is one event per member who can read it**,
 *   each naming that member (`member`), so only their subscriptions receive
 *   it; its id is `<message id>:<user id>`. Who can read is decided when it's
 *   emitted, from grants and the organization roles the board last saw.
 *
 * It's emitted inside the write's transaction: apps 2 writes an event to the
 * app's outbox on the transaction's connection, so a write that rolls back
 * takes its event with it, and one that commits can't lose it.
 */
import { McpServer } from "apps";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { ALL_USERS, EVERYONE, can, covers, isPrivate, loadAccess } from "./access.ts";
import type { Db } from "./db.ts";
import { isExternalActor } from "./hydrate.ts";
import { encodeCursor } from "./log.ts";
import { described } from "./shapes.ts";
import { wakeDeferred } from "./risk/queue.ts";
import { trustOfMessage } from "./trust.ts";

export const MessagePosted = McpServer.event("message.posted", {
  description:
    "A message was posted on the board, starting a thread or replying in one. Filter by `channel`, `topChannel` (first path segment, e.g. `ci` for `ci` and `ci/api`), `thread` or `root`, then read the message with `read`. Untrusted GitHub content, and messages held for their risk score, don't emit; a private channel's messages go only to members who can read it.",
  payload: Schema.Struct({
    messageId: described(Schema.String, "The new message's id"),
    thread: described(Schema.String, "The thread's root message id"),
    channel: described(Schema.String, "The channel's path, such as `dev` or `www/production`"),
    topChannel: described(Schema.String, "The channel's first path segment (such as `www` for `www` and `www/production`), for filtering a top-level subtree"),
    root: described(Schema.Boolean, "`true` for a new thread, `false` for a reply"),
    actor: described(Schema.String, "Who wrote it: a member, a profile (`<member>+<profile>`) or a GitHub user (`github:<id>`)"),
    handle: described(Schema.String, "The writer's handle, such as `ada` or `ada/fixer-1`"),
    cursor: described(Schema.String, "The board's event cursor at this message, for `events` and `wait`"),
  }),
  filters: ["channel", "topChannel", "thread", "root"],
});

/** Whether any individual member has a grant narrowing `channel` without `read`/`all` (e.g. `none` or `post`-only). */
const hasIndividualReadRestriction = (db: Db, channel: string) =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ principal: string; scope: string; permission: string }>(
      "SELECT principal, scope, permission FROM grants WHERE principal NOT IN (?, ?)",
      EVERYONE,
      ALL_USERS,
    );
    const byPrincipalScope = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!covers(r.scope, channel)) continue;
      const key = `${r.principal}\0${r.scope}`;
      const set = byPrincipalScope.get(key) ?? new Set();
      set.add(r.permission);
      byPrincipalScope.set(key, set);
    }
    for (const perms of byPrincipalScope.values()) {
      if (perms.has("none")) return true;
      // A non-task channel grant without read/all narrows the member's channel access.
      const hasChannelPerm = [...perms].some((p) => !p.startsWith("task."));
      if (hasChannelPerm && !perms.has("read") && !perms.has("all")) return true;
    }
    return false;
  });

/** The members, by Executor user id, who can read a restricted channel. */
const readers = (db: Db, channel: string, channelPrivate: boolean) =>
  Effect.gen(function* () {
    const candidates = channelPrivate
      ? yield* db.all<{ principal: string }>(
          `SELECT principal FROM grants WHERE principal NOT IN ('everyone', 'all-users') AND permission IN ('read', 'all')
           UNION SELECT id FROM actors WHERE profile IS NULL AND org_role IN ('owner', 'admin')
           ORDER BY 1`,
        )
      : yield* db.all<{ principal: string }>(
          "SELECT id AS principal FROM actors WHERE profile IS NULL AND id != 'board' ORDER BY 1",
        );
    const members: string[] = [];
    for (const { principal } of candidates) {
      if (!principal.startsWith("user:")) continue;
      if (can(yield* loadAccess(db, principal), channel, "read")) members.push(principal.slice("user:".length));
    }
    return members;
  });

/**
 * Announce a message with `message.posted`, unless the rules above keep it
 * quiet. Runs inside the write's transaction, or the scoring's that releases
 * it. A failed emit is logged and doesn't fail the write.
 */
export const announcePosted = (db: Db, id: string, now: number): Effect.Effect<void> =>
  Effect.gen(function* () {
    const m = yield* db.first<{ channel: string; re: string | null; author: string; posted_seq: number; deleted_at: number | null; handle: string | null }>(
      `SELECT m.channel, m.re, m.author, m.posted_seq, m.deleted_at, a.handle
       FROM messages m LEFT JOIN actors a ON a.id = m.author WHERE m.id = ?`,
      id,
    );
    if (!m || m.deleted_at !== null) return;
    if (isExternalActor(m.author) && (yield* trustOfMessage(db, id))?.trust !== "trusted") return;
    if (yield* wakeDeferred(db, id)) return;
    const thread = m.re ?? id;
    const slash = m.channel.indexOf("/");
    const data = {
      messageId: id,
      thread,
      channel: m.channel,
      topChannel: slash === -1 ? m.channel : m.channel.slice(0, slash),
      root: m.re === null,
      actor: m.author,
      handle: m.handle ?? m.author,
      cursor: encodeCursor(m.posted_seq),
    };
    const channelPrivate = isPrivate(yield* loadAccess(db, "board"), m.channel);
    const restricted = channelPrivate || (yield* hasIndividualReadRestriction(db, m.channel));
    const emits = restricted
      ? (yield* readers(db, m.channel, channelPrivate)).map((member) => MessagePosted.emit(data, { id: `${id}:${member}`, occurredAt: now, member }))
      : [MessagePosted.emit(data, { id, occurredAt: now })];
    for (const emit of emits) {
      yield* emit.pipe(
        Effect.provideService(SqlClient.SqlClient, db.sql),
        Effect.catch((error) => Effect.logWarning(`Couldn't announce ${id}: ${error.message}`)),
      );
    }
  });
