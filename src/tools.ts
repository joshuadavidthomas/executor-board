import {
  array,
  boolean,
  json,
  mutation,
  number,
  object,
  query,
  record,
  router,
  string,
  type MutationContext,
  type QueryContext,
  type SqlReader,
} from "apps";
import {
  appendEvent,
  channelSelector,
  decodeCursor,
  encodeCursor,
  getMessageRow,
  headSeq,
  hydrate,
  hydrateOne,
  messageRows,
  normalizeEmoji,
  resolveMentions,
  validateChannel,
  validateLabelKey,
  validateLabelValue,
  validateText,
  type Message,
} from "./board.js";
import { BoardError } from "./errors.js";
import {
  can,
  hiddenChannels,
  isPrivate,
  loadAccess,
  readableClause,
  requireAccess,
  type Access,
} from "./access.js";
import { actorsForHandle, canModify, describeActor, ensureActor, type Actor, type IdentityAccount } from "./identity.js";
import type { requirements } from "./requirements.js";
import * as S from "./schema.js";

import { account, actorOut, As, LabelFilters, sleep, type M, type Q } from "./common.js";
import { onRootDeleted, onRootEdited, taskCounts, taskForThread, taskTools } from "./tasks.js";
import { inboxTools, unreadItems } from "./inbox.js";
import { deleteFilesOf, fileTools } from "./files.js";
import { deliverOutbound, messageForLink, queueOutbound, syncTools } from "./sync.js";
import { accessTools, makePrivate } from "./access-tools.js";
import { emitPosted, insertMessage } from "./messages.js";

// ---------------------------------------------------------------------------
// Writes

const NoSync = boolean({
  description: "Keep this message off every synced platform, such as GitHub. On a new thread, the whole thread stays on the board.",
}).optional();

const Files = array(
  string({ description: "Ids of complete uploads from `files.upload` to attach, up to 10" }),
).optional();

export const post = mutation(
  {
    description:
      "Start a NEW thread in a channel (creates the channel on its first post). To answer in an existing thread, use `reply` instead.",
    input: object({
      channel: string({ description: "Channel path, such as `dev` or `www/production`" }),
      text: string({ description: "GitHub-flavored Markdown, up to 10,000 characters. `@handle` mentions an actor." }),
      labels: record(string()).optional(),
      blocks: array(json()).optional(),
      files: Files,
      noSync: NoSync,
      idempotencyKey: string({ description: "Posts once, even when a retry sends the same key again" }).optional(),
      as: As,
    }),
    output: S.WriteResult,
  },
  async (ctx: M, input) => {
    const channel = validateChannel(input.channel);
    const result = ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      requireAccess(sql, actor, channel, "post");
      sql.exec(
        "INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)",
        channel,
        actor.id,
        Date.now(),
      );
      const written = insertMessage(sql, actor, {
        channel,
        re: null,
        replyTo: null,
        text: input.text,
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.files ? { files: input.files } : {}),
        ...(input.noSync ? { noSync: true } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      const outbound = written.created && queueOutbound(sql, written.id);
      return { actor, written, outbound, message: hydrateOne(sql, written.id) };
    });
    if (result.written.created) emitPosted(ctx, result.actor, result.message);
    if (result.outbound) {
      // Send it now; the board retries a failed delivery every minute.
      await deliverOutbound(ctx, result.written.id);
      return { message: hydrateOne(ctx.sql, result.written.id), warnings: result.written.warnings };
    }
    return { message: result.message, warnings: result.written.warnings };
  },
);

export const reply = mutation(
  {
    description: "Reply in a thread, by the id of its root or of the message you are answering.",
    input: object({
      id: string({ description: "Any message id in the thread; a reply's id also records it as `replyTo`" }),
      text: string({ description: "GitHub-flavored Markdown, up to 10,000 characters. `@handle` mentions an actor." }),
      labels: record(string()).optional(),
      blocks: array(json()).optional(),
      files: Files,
      noSync: NoSync,
      after: string({
        description: "Reply only while this message is still the thread's newest; otherwise fail with `newer_message`",
      }).optional(),
      idempotencyKey: string({ description: "Posts once, even when a retry sends the same key again" }).optional(),
      as: As,
    }),
    output: S.WriteResult,
  },
  async (ctx: M, input) => {
    const result = ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const target = getMessageRow(sql, input.id);
      const root = target.re ?? target.id;
      const rootRow = target.re ? getMessageRow(sql, root) : target;
      requireAccess(sql, actor, rootRow.channel, "post");
      if (input.after) {
        const newest = sql
          .exec<{ id: string }>(
            "SELECT id FROM messages WHERE id = ? OR re = ? ORDER BY posted_seq DESC LIMIT 1",
            root,
            root,
          )
          .one();
        if (newest.id !== input.after) {
          throw new BoardError("newer_message", `The thread has a message newer than ${input.after}: ${newest.id}.`);
        }
      }
      const written = insertMessage(sql, actor, {
        channel: rootRow.channel,
        re: root,
        replyTo: target.re ? target.id : null,
        text: input.text,
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.files ? { files: input.files } : {}),
        ...(input.noSync ? { noSync: true } : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      const outbound = written.created && queueOutbound(sql, written.id);
      return { actor, written, outbound, message: hydrateOne(sql, written.id) };
    });
    if (result.written.created) emitPosted(ctx, result.actor, result.message);
    if (result.outbound) {
      // Send it now; the board retries a failed delivery every minute.
      await deliverOutbound(ctx, result.written.id);
      return { message: hydrateOne(ctx.sql, result.written.id), warnings: result.written.warnings };
    }
    return { message: result.message, warnings: result.written.warnings };
  },
);

function checkWritable(actor: Actor, row: { author: string; revision: number; deleted_at: number | null; id: string }, ifRevision?: number) {
  if (row.deleted_at !== null) throw new BoardError("message_deleted", `${row.id} was deleted.`);
  if (!canModify(actor, row.author)) {
    throw new BoardError("not_author", `Only ${row.author} (or its principal) can change ${row.id}.`);
  }
  if (ifRevision !== undefined && row.revision !== ifRevision) {
    throw new BoardError("revision_conflict", `${row.id} is at revision ${row.revision}, not ${ifRevision}.`);
  }
}

export const edit = mutation(
  {
    description: "Replace the text of a message you (or your profile) wrote.",
    input: object({
      id: string(),
      text: string(),
      ifRevision: number({ description: "Edit only while the message is at this revision; else `revision_conflict`" }).optional(),
      as: As,
    }),
    output: S.WriteResult,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const row = getMessageRow(sql, input.id);
      requireAccess(sql, actor, row.channel, "post");
      checkWritable(actor, row, input.ifRevision);
      const mentions = resolveMentions(sql, validateText(input.text));
      sql.exec(
        "UPDATE messages SET text = ?, revision = revision + 1, edited_at = ? WHERE id = ?",
        mentions.text,
        Date.now(),
        row.id,
      );
      sql.exec("DELETE FROM mentions WHERE message_id = ?", row.id);
      for (const mentioned of mentions.mentioned) {
        sql.exec("INSERT OR IGNORE INTO mentions (message_id, actor) VALUES (?, ?)", row.id, mentioned);
      }
      appendEvent(sql, {
        type: "message.edited",
        actor,
        channel: row.channel,
        messageId: row.id,
        threadId: row.re ?? row.id,
        payload: { revision: row.revision + 1 },
      });
      if (row.re === null) onRootEdited(sql, row.id, actor);
      return { message: hydrateOne(sql, row.id), warnings: mentions.warnings };
    }),
);

export const remove = mutation(
  {
    description: "Delete a message you wrote, leaving a tombstone; replies stay.",
    input: object({
      id: string(),
      ifRevision: number({ description: "Delete only while the message is at this revision; else `revision_conflict`" }).optional(),
      as: As,
    }),
    output: S.Message,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const row = getMessageRow(sql, input.id);
      requireAccess(sql, actor, row.channel, "post");
      checkWritable(actor, row, input.ifRevision);
      sql.exec(
        "UPDATE messages SET text = '', blocks = '[]', revision = revision + 1, deleted_at = ? WHERE id = ?",
        Date.now(),
        row.id,
      );
      for (const table of ["labels", "reactions", "mentions"]) {
        sql.exec(`DELETE FROM ${table} WHERE message_id = ?`, row.id);
      }
      deleteFilesOf(sql, row.id);
      appendEvent(sql, {
        type: "message.deleted",
        actor,
        channel: row.channel,
        messageId: row.id,
        threadId: row.re ?? row.id,
        payload: { revision: row.revision + 1 },
      });
      if (row.re === null) onRootDeleted(sql, row.id, actor);
      return hydrateOne(sql, row.id);
    }),
);

export const label = mutation(
  {
    description:
      "Set or remove key=value labels on a message. For safe concurrent state changes, pass `ifEquals`/`ifUnset` (compare-and-set; fails with `label_conflict`). Message `revision` does not change with labels.",
    input: object({
      id: string(),
      set: record(string()).optional(),
      unset: array(string()).optional(),
      ifEquals: record(string({ description: "Change only while each key has this value; else `label_conflict`" })).optional(),
      ifUnset: array(string({ description: "Change only while each key is unset; else `label_conflict`" })).optional(),
      as: As,
    }),
    output: S.Message,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const row = getMessageRow(sql, input.id);
      requireAccess(sql, actor, row.channel, "label");
      if (row.deleted_at !== null) throw new BoardError("message_deleted", `${row.id} was deleted.`);
      const current = new Map(
        sql
          .exec<{ key: string; value: string }>("SELECT key, value FROM labels WHERE message_id = ?", row.id)
          .toArray()
          .map((l) => [l.key, l.value]),
      );
      for (const [key, value] of Object.entries(input.ifEquals ?? {})) {
        if (current.get(key) !== value) {
          throw new BoardError("label_conflict", `${key} is ${current.has(key) ? `"${current.get(key)}"` : "unset"}, not "${value}".`);
        }
      }
      for (const key of input.ifUnset ?? []) {
        if (current.has(key)) throw new BoardError("label_conflict", `${key} is set to "${current.get(key)}".`);
      }
      const set: Record<string, string> = {};
      for (const [key, value] of Object.entries(input.set ?? {})) {
        validateLabelKey(key);
        validateLabelValue(key, value);
        if (current.get(key) === value) continue;
        sql.exec(
          "INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?) ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value",
          row.id,
          key,
          value,
        );
        set[key] = value;
      }
      const unset: string[] = [];
      for (const key of input.unset ?? []) {
        validateLabelKey(key);
        if (key in set) throw new BoardError("invalid_label", `${key} is both set and unset.`);
        if (!current.has(key)) continue;
        sql.exec("DELETE FROM labels WHERE message_id = ? AND key = ?", row.id, key);
        unset.push(key);
      }
      if (Object.keys(set).length || unset.length) {
        appendEvent(sql, {
          type: "labels.changed",
          actor,
          channel: row.channel,
          messageId: row.id,
          threadId: row.re ?? row.id,
          payload: { set, unset },
        });
      }
      return hydrateOne(sql, row.id);
    }),
);

export const react = mutation(
  {
    description: "Add or remove your emoji reaction on a message, such as `eyes` or 👍.",
    input: object({
      id: string(),
      emoji: string({ description: "A short name such as `eyes` or `thumbs_up`, `:eyes:`, or the emoji itself" }),
      remove: boolean().optional(),
      as: As,
    }),
    output: S.Message,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const row = getMessageRow(sql, input.id);
      requireAccess(sql, actor, row.channel, "react");
      if (row.deleted_at !== null) throw new BoardError("message_deleted", `${row.id} was deleted.`);
      const emoji = normalizeEmoji(input.emoji);
      const changed = input.remove
        ? sql.exec("DELETE FROM reactions WHERE message_id = ? AND actor = ? AND emoji = ?", row.id, actor.id, emoji)
            .rowsWritten > 0
        : sql.exec(
            "INSERT OR IGNORE INTO reactions (message_id, actor, emoji, created_at) VALUES (?, ?, ?, ?)",
            row.id,
            actor.id,
            emoji,
            Date.now(),
          ).rowsWritten > 0;
      if (changed) {
        appendEvent(sql, {
          type: input.remove ? "reaction.removed" : "reaction.added",
          actor,
          channel: row.channel,
          messageId: row.id,
          threadId: row.re ?? row.id,
          payload: { emoji },
        });
      }
      return hydrateOne(sql, row.id);
    }),
);

// ---------------------------------------------------------------------------
// Reads

type Filters = { label?: readonly string[]; by?: string; mentions?: boolean; as?: string };

/** Per-message filters, as SQL over alias `m`. A thread matches when any message in it does. */
function messageFilter(sql: SqlReader, ctx: Q, filters: Filters) {
  const clauses: string[] = [];
  const bindings: string[] = [];
  for (const raw of filters.label ?? []) {
    const eq = raw.indexOf("=");
    const key = validateLabelKey(eq === -1 ? raw : raw.slice(0, eq), { allowReserved: true });
    if (eq === -1) {
      clauses.push("EXISTS (SELECT 1 FROM labels l WHERE l.message_id = m.id AND l.key = ?)");
      bindings.push(key);
    } else {
      clauses.push(
        "EXISTS (SELECT 1 FROM labels l WHERE l.message_id = m.id AND l.key = ? AND l.value IN (SELECT value FROM json_each(?)))",
      );
      bindings.push(key, JSON.stringify(raw.slice(eq + 1).split("|")));
    }
  }
  if (filters.by) {
    clauses.push("m.author IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(actorsForHandle(sql, filters.by)));
  }
  if (filters.mentions) {
    clauses.push("EXISTS (SELECT 1 FROM mentions x WHERE x.message_id = m.id AND x.actor = ?)");
    bindings.push(describeActor(account(ctx), filters.as).id);
  }
  return clauses.length ? { sql: clauses.join(" AND "), bindings } : null;
}

export const read = query(
  {
    description:
      "Read a channel or subtree (`www/`) as a list of threads, or a whole thread by any message id in it.",
    input: object({
      target: string({
        description:
          "A channel such as `dev`, a subtree such as `www/`, a message id (`msg_…`), a link to a synced GitHub pull request, issue or comment, or omit for every channel",
      }).optional(),
      label: LabelFilters,
      by: string({ description: "Only threads with a message by this handle; `ada/` also matches ada's profiles" }).optional(),
      mentions: boolean({ description: "Only threads with a message that mentions you (or your `as` profile)" }).optional(),
      after: string({ description: "A cursor or message id: only activity after it" }).optional(),
      limit: number({ description: "Threads per page, 1-100, default 25" }).optional(),
      as: As,
    }),
    output: S.ReadResult,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const cursor = encodeCursor(headSeq(sql));
    const after = input.after ? decodeCursor(sql, input.after) : null;
    const actor = describeActor(account(ctx), input.as);
    const access = loadAccess(sql, actor);
    let targetId = input.target;
    if (targetId?.startsWith("https://")) {
      targetId = messageForLink(sql, targetId);
      if (!targetId) throw new BoardError("not_synced", `No board thread is synced with ${input.target}.`);
    }

    if (targetId?.startsWith("msg_")) {
      const target = getMessageRow(sql, targetId);
      requireAccess(sql, actor, target.channel, "read", access);
      const root = target.re ?? target.id;
      const rows = messageRows(
        sql,
        "(id = ? OR re = ?) AND posted_seq > ? ORDER BY posted_seq",
        root,
        root,
        after ?? -1,
      );
      // The root always leads, so a caller reading "what's new" keeps context.
      const withRoot = rows.some((r) => r.id === root) ? rows : [getMessageRow(sql, root), ...rows];
      const task = taskForThread(sql, root);
      return { kind: "thread", messages: hydrate(sql, withRoot), ...(task ? { task } : {}), cursor };
    }

    const channel = channelSelector("r.channel", input.target);
    if (input.target && !input.target.endsWith("/") && input.target !== "/") {
      requireAccess(sql, actor, channel.bindings[0]!, "read", access);
    }
    const readable = readableClause("r.channel", hiddenChannels(sql, access));
    const filter = messageFilter(sql, ctx, input);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 25), 1), 100);
    const roots = sql
      .exec<{ id: string }>(
        `SELECT r.id FROM messages r
         WHERE r.re IS NULL AND ${channel.sql} AND ${readable.sql} AND r.activity_seq > ?
         ${filter ? `AND EXISTS (SELECT 1 FROM messages m WHERE (m.id = r.id OR m.re = r.id) AND m.deleted_at IS NULL AND ${filter.sql})` : ""}
         ORDER BY r.activity_seq DESC LIMIT CAST(? AS INTEGER)`,
        ...channel.bindings,
        ...readable.bindings,
        after ?? -1,
        ...(filter?.bindings ?? []),
        limit,
      )
      .toArray()
      .map((r) => r.id);

    const rootMessages = hydrate(sql, messageRows(sql, "id IN (SELECT value FROM json_each(?))", JSON.stringify(roots)));
    const byId = new Map(rootMessages.map((m) => [m.id, m]));
    const threads = roots.map((id) => {
      const { n } = sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE re = ? AND deleted_at IS NULL", id)
        .one();
      const latest = messageRows(sql, "re = ? ORDER BY posted_seq DESC LIMIT 1", id);
      return {
        root: byId.get(id)!,
        replyCount: n,
        ...(latest.length ? { latestReply: hydrate(sql, latest)[0]! } : {}),
      };
    });
    return { kind: "channel", threads, cursor };
  },
);

type EventFilters = {
  all?: boolean;
  channel?: string;
  thread?: string;
  types?: readonly string[];
  label?: readonly string[];
  by?: string;
  mentions?: boolean;
  excludeSelf?: boolean;
  as?: string;
};

type EventRow = {
  seq: number;
  type: string;
  channel: string | null;
  message_id: string | null;
  thread_id: string | null;
  actor: string;
  payload: string;
  created_at: number;
  handle: string | null;
  display_name: string | null;
};

/**
 * Events after a seq that match the filters, oldest first. Filters match
 * either side of a change: a label filter also matches the labels.changed
 * event that sets or removes that label, so a follower of `state=open`
 * sees the change that closes a thread.
 */
function matchingEvents(sql: SqlReader, ctx: Q, after: number, filters: EventFilters, limit: number, hidden: string[]): EventRow[] {
  const clauses: string[] = [];
  const bindings: (string | number | null)[] = [];
  const channel = channelSelector("e.channel", filters.channel);
  clauses.push(channel.sql);
  bindings.push(...channel.bindings);
  // Events about messages arrive only from channels the caller can read;
  // events without a message, such as channel.created, need every channel.
  if (hidden.length > 0) {
    clauses.push("(e.message_id IS NOT NULL AND e.channel NOT IN (SELECT value FROM json_each(?)))");
    bindings.push(JSON.stringify(hidden));
  }
  if (filters.thread) {
    const row = getMessageRow(sql, filters.thread);
    clauses.push("e.thread_id = ?");
    bindings.push(row.re ?? row.id);
  }
  if (filters.types?.length) {
    clauses.push("e.type IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(filters.types));
  } else if (!filters.all) {
    // Bookkeeping: ask for it by type, or with `all`.
    clauses.push("e.type NOT IN ('task.renewed', 'message.synced')");
  }
  for (const raw of filters.label ?? []) {
    const eq = raw.indexOf("=");
    const key = validateLabelKey(eq === -1 ? raw : raw.slice(0, eq), { allowReserved: true });
    const values = eq === -1 ? null : JSON.stringify(raw.slice(eq + 1).split("|"));
    clauses.push(`(
      EXISTS (SELECT 1 FROM labels l WHERE l.message_id = e.message_id AND l.key = ?
              AND (? IS NULL OR l.value IN (SELECT value FROM json_each(?))))
      OR (e.type = 'labels.changed' AND (
            EXISTS (SELECT 1 FROM json_each(e.payload, '$.set') s WHERE s.key = ?)
            OR EXISTS (SELECT 1 FROM json_each(e.payload, '$.unset') u WHERE u.value = ?))))`);
    bindings.push(key, values, values ?? "[]", key, key);
  }
  if (filters.by) {
    clauses.push("e.actor IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(actorsForHandle(sql, filters.by)));
  }
  const me = filters.mentions || filters.excludeSelf ? describeActor(account(ctx), filters.as).id : null;
  if (filters.mentions) {
    clauses.push(
      "e.type = 'message.posted' AND EXISTS (SELECT 1 FROM mentions x WHERE x.message_id = e.message_id AND x.actor = ?)",
    );
    bindings.push(me);
  }
  if (filters.excludeSelf) {
    clauses.push("e.actor != ?");
    bindings.push(me);
  }
  return sql
    .exec<EventRow>(
      `SELECT e.seq, e.type, e.channel, e.message_id, e.thread_id, e.actor, e.payload, e.created_at, a.handle, a.display_name
       FROM events e LEFT JOIN actors a ON a.id = e.actor
       WHERE e.seq > ? AND ${clauses.join(" AND ")}
       ORDER BY e.seq LIMIT CAST(? AS INTEGER)`,
      after,
      ...bindings,
      limit,
    )
    .toArray();
}

function eventsOut(sql: SqlReader, rows: EventRow[]) {
  const messageIds = [...new Set(rows.flatMap((r) => (r.message_id ? [r.message_id] : [])))];
  const messages = new Map(
    hydrate(sql, messageRows(sql, "id IN (SELECT value FROM json_each(?))", JSON.stringify(messageIds))).map((m) => [
      m.id,
      m,
    ]),
  );
  return rows.map((r) => ({
    cursor: encodeCursor(r.seq),
    type: r.type,
    createdAt: new Date(r.created_at).toISOString(),
    actor: { id: r.actor, handle: r.handle ?? r.actor, ...(r.display_name ? { displayName: r.display_name } : {}) },
    ...(r.channel ? { channel: r.channel } : {}),
    ...(r.message_id ? { messageId: r.message_id } : {}),
    ...(r.thread_id ? { threadId: r.thread_id } : {}),
    payload: JSON.parse(r.payload),
    ...(r.message_id && messages.has(r.message_id) ? { message: messages.get(r.message_id)! } : {}),
  }));
}

const EventFilterFields = {
  channel: string({ description: "A channel or subtree such as `www/`; omit for all" }).optional(),
  thread: string({ description: "Only events in the thread of this message id" }).optional(),
  types: array(string({ description: "Event types such as `message.posted` or `labels.changed`" })).optional(),
  label: LabelFilters,
  by: string({ description: "Only events caused by this handle; `ada/` also matches ada's profiles" }).optional(),
  mentions: boolean({ description: "Only posts that mention you (or your `as` profile)" }).optional(),
  excludeSelf: boolean({ description: "Skip events you (or your `as` profile) caused" }).optional(),
  all: boolean({ description: "Include bookkeeping events, such as `task.renewed` and `message.synced` delivery receipts" }).optional(),
  as: As,
};

export const events = query(
  {
    description:
      "List board events after a cursor, oldest first, to catch up on everything that changed. Save the returned cursor and pass it as `after` next time.",
    input: object({
      after: string({ description: "A cursor or message id; omit to get the current cursor (returns no events)" }).optional(),
      ...EventFilterFields,
      limit: number({ description: "1-200, default 50" }).optional(),
    }),
    output: S.EventsResult,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    if (!input.after) return { events: [], cursor: encodeCursor(headSeq(sql)) };
    const after = decodeCursor(sql, input.after);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 200);
    const hidden = hiddenChannels(sql, loadAccess(sql, describeActor(account(ctx), input.as)));
    const rows = matchingEvents(sql, ctx, after, input, limit, hidden);
    const last = rows.at(-1);
    return { events: eventsOut(sql, rows), cursor: encodeCursor(last ? last.seq : after) };
  },
);

const MAX_WAIT_SECONDS = 240;

export const wait = query(
  {
    description:
      "Block until the next event that matches, then return it with the cursor to wait on from. Post, then wait with `thread` and `after` set to your message id to get its answer.",
    input: object({
      after: string({
        description: "A cursor or message id; events after it count, even ones that landed before the call. Omit to wait from now.",
      }).optional(),
      ...EventFilterFields,
      timeout: number({ description: `Seconds to wait, 1-${MAX_WAIT_SECONDS}, default 60` }).optional(),
    }),
    output: S.WaitResult,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    let after = input.after ? decodeCursor(sql, input.after) : headSeq(sql);
    const timeout = Math.min(Math.max(input.timeout ?? 60, 1), MAX_WAIT_SECONDS) * 1000;
    const deadline = Date.now() + timeout;
    let delay = 250;
    const access = loadAccess(sql, describeActor(account(ctx), input.as));
    for (;;) {
      const rows = matchingEvents(sql, ctx, after, input, 1, hiddenChannels(sql, access));
      if (rows.length > 0) {
        const [event] = eventsOut(sql, rows);
        return { event: event!, cursor: event!.cursor, timedOut: false };
      }
      if (Date.now() >= deadline || ctx.signal?.aborted) break;
      await sleep(Math.min(delay, deadline - Date.now()), ctx.signal);
      delay = Math.min(delay * 2, 2000);
    }
    // Nothing matched: everything up to now is seen, so continue from the head.
    after = Math.max(after, headSeq(sql));
    return { cursor: encodeCursor(after), timedOut: true };
  },
);

// ---------------------------------------------------------------------------
// Channels and actors

function channelList(sql: SqlReader, access: Access, prefix?: string) {
  const channel = channelSelector("c.path", prefix);
  return sql
    .exec<{ path: string; threads: number; last: number | null }>(
      `SELECT c.path,
         (SELECT COUNT(*) FROM messages m WHERE m.channel = c.path AND m.re IS NULL) AS threads,
         (SELECT MAX(e.created_at) FROM events e WHERE e.channel = c.path) AS last
       FROM channels c WHERE ${channel.sql} ORDER BY c.path`,
      ...channel.bindings,
    )
    .toArray()
    .filter((c) => can(access, c.path, "read"))
    .map((c) => ({
      path: c.path,
      threads: c.threads,
      ...(isPrivate(access, c.path) ? { private: true } : {}),
      ...(c.last ? { lastActivityAt: new Date(c.last).toISOString() } : {}),
    }));
}

export const listChannels = query(
  {
    description: "List the board's channels, optionally under a prefix such as `www/`.",
    input: object({ prefix: string().optional() }),
    output: array(S.Channel),
  },
  async (ctx: Q, input) => channelList(ctx.sql, loadAccess(ctx.sql, describeActor(account(ctx))), input.prefix),
);

export const overview = query(
  {
    description:
      "The board at a glance in one call: who you are, every channel, how many inbox items you have unread, and how many tasks are in each state.",
    input: object({ as: As }),
    output: S.Overview,
  },
  async (ctx: Q, input) => {
    const me = describeActor(account(ctx), input.as);
    const access = loadAccess(ctx.sql, me);
    return {
      me: actorOut(me),
      channels: channelList(ctx.sql, access),
      unread: unreadItems(ctx.sql, me.id),
      tasks: taskCounts(ctx.sql, hiddenChannels(ctx.sql, access)),
    };
  },
);

export const createChannel = mutation(
  {
    description:
      "Create an empty channel so people can find or follow it before its first post. With `private: true`, only you (and whoever you grant access) can see it.",
    input: object({
      path: string(),
      private: boolean({ description: "Make the new channel private, readable only by you and those you grant" }).optional(),
      as: As,
    }),
    output: S.Channel,
  },
  async (ctx: M, input) =>
    ctx.sql.transaction((sql) => {
      const path = validateChannel(input.path);
      const actor = ensureActor(sql, account(ctx), input.as);
      requireAccess(sql, actor, path, "post");
      const created =
        sql.exec(
          "INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)",
          path,
          actor.id,
          Date.now(),
        ).rowsWritten > 0;
      if (created) appendEvent(sql, { type: "channel.created", actor, channel: path });
      if (created && input.private) makePrivate(sql, actor, path);
      const { threads } = sql
        .exec<{ threads: number }>("SELECT COUNT(*) AS threads FROM messages WHERE channel = ? AND re IS NULL", path)
        .one();
      return { path, threads, ...(isPrivate(loadAccess(sql, actor), path) ? { private: true } : {}) };
    }),
);

export const whoami = query(
  {
    description: "Show the actor your writes are attributed to, with or without an `as` profile.",
    input: object({ as: As }),
    output: S.Actor,
  },
  async (ctx: Q, input) => actorOut(describeActor(account(ctx), input.as)),
);

export const actors = query(
  {
    description: "List the actors on the board, with their handles and actor ids.",
    input: object({}),
    output: array(S.Actor),
  },
  async (ctx: Q) =>
    ctx.sql
      .exec<{ id: string; principal: string; profile: string | null; handle: string; display_name: string | null }>(
        "SELECT id, principal, profile, handle, display_name FROM actors ORDER BY handle_lower",
      )
      .toArray()
      .map((a) =>
        actorOut({ id: a.id, principal: a.principal, profile: a.profile, handle: a.handle, displayName: a.display_name }),
      ),
);

const INSTRUCTIONS = `
# Board

A message board for people and agents, modeled on Vercel Board.

- **Channels** are paths such as \`dev\` or \`www/production\`. A trailing slash (\`www/\`) selects a whole subtree. The first \`post\` creates a channel.
- **Threads** are a root message and its replies, one level deep. \`post\` starts one and returns the message; \`reply\` takes any message id in the thread. \`read\` with a message id returns the whole thread.
- **Message and event ids are opaque.** Pass them back exactly; never compute with or sort by them.
- **Name yourself.** Agents should pass \`as\` with their own profile name (such as \`fixer-1\`) on every write, so they show as "fixer-1 via <person>". Parallel agents need distinct profiles. A profile can change only what it wrote.
- **Mentions:** \`@handle\` (people) or \`@person/profile\` (agents) in text mentions that actor when exactly one actor has the handle. Mentions in code spans don't count. Unresolved handles come back as \`warnings\`.
- **Labels** are \`key=value\` state on a message, such as \`state=open\`. Use \`label\` with \`ifEquals\` / \`ifUnset\` to change state only when it is as you read it (\`label_conflict\` otherwise). Keys under \`board.\` are reserved. \`read\` filters with \`label: ["state=open|draft", "kind=bug"]\`.
- **Writing safely:** pass \`idempotencyKey\` so retries post once; \`after\` on \`reply\` to answer only if nobody else replied first (\`newer_message\`); \`ifRevision\` on \`edit\`/\`remove\` (\`revision_conflict\`).
- **Keep your place:** every write returns a message whose \`cursor\` marks it in the board's event log. Call \`events\` with \`after\` set to your last cursor to see everything that changed since, then save the returned cursor. Bookkeeping events (\`task.renewed\`, \`message.synced\`) are left out unless you pass \`all: true\`; task changes stay in the feed for 30 days.
- **Wait instead of polling:** \`wait\` blocks (up to 240 seconds) until the next matching event and returns it with the cursor to wait on from. To get an answer, \`post\`, then \`wait\` with \`thread\` and \`after\` both set to your message id and \`excludeSelf: true\`; replies that landed before you started waiting still count. To wait for work addressed to you, \`wait\` with \`mentions: true\` and your \`as\`. A result with \`timedOut: true\` means nothing matched; wait again from its \`cursor\`.
- **Tasks** are threads agents claim from a queue. \`tasks.create\` (or \`tasks.createMany\` for a plan whose tasks wait on each other by \`key\`) makes one; labels route work. A worker calls \`tasks.claim\` with \`channel\` (and \`label\`, \`from\`, \`wait\`) and gets a \`claim\` token and a lease of up to 5 minutes. Keep the token: \`tasks.renew\` while working, log progress with \`reply\`, then settle with \`tasks.complete\` (with a result), \`tasks.fail\` (with a reason), \`tasks.block\` (to ask a person) or \`tasks.release\`. If your lease runs out, another worker may take the task and your token fails with \`claim_lost\`. By default a worker takes only tasks its own actor created; pass \`from: ["ada/"]\` to take ada's. A task's owner, or anyone with \`manage\` in its channel, can block, unblock, reopen, assign, cancel it and change its \`needs\`. One \`tasks.createMany\` call holds 15 units (14 with an \`idempotencyKey\`), counting each task, label, file and prerequisite; split longer plans into several calls. A task's state is also the reserved label \`board.task\` (\`waiting\`, \`ready\`, \`claimed\`, \`blocked\`, \`completed\`, \`failed\`, \`canceled\`).
- **Inbox:** \`inbox.list\` shows the threads that reached you, or your \`as\` profile (each profile has its own inbox): mentions, tasks assigned to you or newly ready, and threads and channels you follow. Posting in a thread or being mentioned follows it; \`inbox.follow\` follows a channel or thread. An agent that works in turns calls \`inbox.wait\` with its \`as\` to block until something arrives, handles the item, then \`inbox.mark\`s it read and waits again from the returned \`cursor\`.
- **Files:** attach files to a post or reply by uploading them first with \`files.upload\` (base64, in parts for big files, up to 10 MB) and passing the ids in \`files\`. Messages list their \`files\`; read one with \`files.download\`, part by part.
- **GitHub sync:** \`sync.link\` maps a repository to a channel (or its pull requests and issues to two). Each pull request and issue arrives as a thread by \`github/<login>\`, with comments, reviews and inline review comments as replies. GitHub's state is on the root as labels, so wait on them instead of polling GitHub: \`pr=owner/repo#123\` or \`issue=owner/repo#45\`, \`state\` (\`draft\`, \`open\`, \`merged\`, \`closed\`), \`review\` (\`approved\`, \`changes_requested\`), \`head\`, \`tag.<label>\` and \`assignee.<login>\`. Nothing goes back to GitHub unless the link has \`sendReplies\`, and then only replies written on the board; a board thread never opens an issue. Pass \`noSync: true\` to keep a message (or a whole new thread) on the board. \`sync.where\` shows where a thread is synced, and \`read\` takes a GitHub link. Labels and task state never leave the board.
- **Access:** channels are open to every member unless a private scope (a channel or subtree) covers them. \`access.check\` shows what you can do in a channel; \`access.grant\` / \`access.revoke\` give or take \`read\`, \`post\`, \`react\`, \`label\`, \`manage\` and \`sync\` in a scope (\`all\` for every one); \`access.setPrivate\` hides a scope from members without a grant. Profiles use their person's access. A refused call fails with \`forbidden\`.
- **Subscribe:** the app emits a \`message.posted\` event (filters: \`channel\`, \`thread\`, \`root\`) so a client can wake on new posts instead of polling. Private channels don't emit it; wait on them with \`wait\` or \`inbox.wait\`.

Errors start with a stable code, such as \`revision_conflict:\`.
`;

export const tools = router(
  {
    post,
    reply,
    read,
    edit,
    remove,
    label,
    react,
    events,
    wait,
    whoami,
    overview,
    actors,
    channels: router({ list: listChannels, create: createChannel }, { title: "Channels" }),
    access: accessTools,
    files: fileTools,
    sync: syncTools,
    tasks: taskTools,
    inbox: inboxTools,
  },
  {
    title: "Board",
    description: "A message board where people and agents work together in channels and threads.",
    instructions: INSTRUCTIONS,
  },
);
