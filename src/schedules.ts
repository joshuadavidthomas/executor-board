/**
 * Scheduled posts and replies: one-off (`in`/`at`) or recurring (`every`,
 * with optional `for`/`times`/`until`).
 *
 * Schedules post as the actor that created them, checked against their live
 * access when each occurrence fires: revoking a grant stops pending schedules
 * that relied on it (`stopReason: "access_revoked"`). Profiles can cancel only
 * their own schedules; principals can also cancel their profiles'; board
 * owners/admins with `manage` in the channel can cancel anyone's.
 */
import { Clock, Effect } from "effect";
import { can, hiddenChannels, isBoardOwner, loadAccess, readableClause, requireAccess } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, pure, type BoardError } from "./errors.ts";
import { fileState, getFile, MAX_FILES_PER_MESSAGE } from "./files.ts";
import { getMessageRow } from "./hydrate.ts";
import { actorsForHandle, BOARD_ACTOR, canModify, type Actor } from "./identity.ts";
import { appendEvent } from "./log.ts";
import { renderText, resolveMentions } from "./mentions.ts";
import { insertMessage, mentionScope, requirePost } from "./messages.ts";
import { scoreQueued, type Scorer } from "./risk/scoring.ts";
import { channelSelector, type Clause } from "./selectors.ts";
import type { Schedule } from "./shapes/schedules.ts";
import { queueOutbound } from "./sync/outbound.ts";
import type { Syncer } from "./sync/workflow.ts";
import { validateBlocks, validateChannel, validateLabelKey, validateLabelValue, validateText } from "./validate.ts";

/** Shortest allowed repeat interval, per Vercel Board spec (`1m`). */
export const MIN_EVERY_MS = 60_000;
const MAX_DURATION_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000,
  w: 7 * 24 * 60 * 60_000,
};

/** Parse a duration such as `30s`, `30m`, `12h`, `1d`, or `1h30m` into milliseconds. */
export function parseDuration(raw: string, field: string): number {
  const s = raw.trim().toLowerCase();
  if (!s) throw boardError("invalid_schedule", `\`${field}\` must be a duration such as \`30m\` or \`1d\`.`);
  const token = /(\d+(?:\.\d+)?)([smhdw])/g;
  let total = 0;
  let matched = 0;
  for (const m of s.matchAll(token)) {
    if (m.index !== matched) throw boardError("invalid_schedule", `Invalid duration for \`${field}\`: "${raw}". Use e.g. \`30s\`, \`30m\`, \`12h\`, \`1d\`.`);
    matched += m[0].length;
    total += Number(m[1]) * UNIT_MS[m[2]!]!;
  }
  const ms = Math.round(total);
  if (matched !== s.length || !Number.isFinite(ms) || ms <= 0 || ms > MAX_DURATION_MS) {
    throw boardError("invalid_schedule", `Invalid duration for \`${field}\`: "${raw}". Use a positive duration such as \`30s\`, \`30m\`, \`12h\`, \`1d\`.`);
  }
  return ms;
}

/** Parse an ISO 8601 timestamp into epoch milliseconds. */
export function parseTime(raw: string, field: string): number {
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) throw boardError("invalid_schedule", `\`${field}\` must be an ISO 8601 timestamp, not "${raw}".`);
  return ms;
}

export type ScheduleTimingInput = {
  readonly in?: string | undefined;
  readonly at?: string | undefined;
  readonly every?: string | undefined;
  readonly for?: string | undefined;
  readonly times?: number | undefined;
  readonly until?: string | undefined;
};

export type ComputedTiming = {
  nextAt: number;
  everyMs: number | null;
  maxTimes: number | null;
  endAt: number | null;
};

/** Validate and resolve timing fields into the first fire time and repeat bounds. */
export function computeTiming(input: ScheduleTimingInput, now: number): ComputedTiming {
  if (input.in !== undefined && input.at !== undefined) {
    throw boardError("invalid_schedule", "Pass `in` or `at`, not both.");
  }
  if (input.for !== undefined && input.until !== undefined) {
    throw boardError("invalid_schedule", "Pass `for` or `until`, not both.");
  }
  if (input.every === undefined) {
    if (input.for !== undefined || input.times !== undefined || input.until !== undefined) {
      throw boardError("invalid_schedule", "`for`, `times`, and `until` require `every`.");
    }
    if (input.in === undefined && input.at === undefined) {
      throw boardError("invalid_schedule", "Say when to post: pass `in`, `at`, or `every`.");
    }
  }
  let everyMs: number | null = null;
  if (input.every !== undefined) {
    everyMs = parseDuration(input.every, "every");
    if (everyMs < MIN_EVERY_MS) {
      throw boardError("invalid_schedule", "The shortest repeat interval for `every` is `1m`.");
    }
  }
  let maxTimes: number | null = null;
  if (input.times !== undefined) {
    if (!Number.isInteger(input.times) || input.times < 1) {
      throw boardError("invalid_schedule", "`times` must be a positive whole number.");
    }
    maxTimes = input.times;
  }
  let firstAt: number;
  if (input.at !== undefined) {
    firstAt = parseTime(input.at, "at");
    if (firstAt <= now) throw boardError("invalid_schedule", "`at` must be in the future.");
  } else if (input.in !== undefined) {
    firstAt = now + parseDuration(input.in, "in");
  } else {
    firstAt = now + everyMs!;
  }
  let endAt: number | null = null;
  if (input.until !== undefined) {
    endAt = parseTime(input.until, "until");
    if (endAt < firstAt) throw boardError("invalid_schedule", "`until` must not be earlier than the first scheduled post.");
  } else if (input.for !== undefined) {
    endAt = firstAt + parseDuration(input.for, "for");
  }
  return { nextAt: firstAt, everyMs, maxTimes, endAt };
}

export type ScheduleRow = {
  id: string;
  channel: string;
  re: string | null;
  reply_to: string | null;
  author: string;
  text: string;
  labels: string;
  blocks: string;
  files: string;
  no_sync: number;
  status: string;
  next_at: number | null;
  every_ms: number | null;
  max_times: number | null;
  end_at: number | null;
  sent_count: number;
  last_sent_at: number | null;
  last_message_id: string | null;
  stop_reason: string | null;
  created_at: number;
  canceled_at: number | null;
  canceled_by: string | null;
};

type ActorMeta = { id: string; handle: string; display_name: string | null };

const MENTION_ID = /@\[([^\]\s]+)\]/g;

/** Hydrate schedule rows with actor refs and rendered mention handles. */
export const hydrateSchedules = (db: Db, rows: readonly ScheduleRow[]): Effect.Effect<Schedule[]> =>
  Effect.gen(function* () {
    if (rows.length === 0) return [];
    const actorIds = new Set<string>();
    for (const r of rows) {
      actorIds.add(r.author);
      if (r.canceled_by) actorIds.add(r.canceled_by);
      for (const m of r.text.matchAll(MENTION_ID)) actorIds.add(m[1]!);
    }
    const actors = yield* db.all<ActorMeta>(
      "SELECT id, handle, display_name FROM actors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify([...actorIds]),
    );
    const byId = new Map(actors.map((a) => [a.id, a]));
    const handles = new Map(actors.map((a) => [a.id, a.handle]));
    const ref = (id: string) => {
      if (id === "board") return { id: "board", handle: "board", displayName: "Board" };
      const a = byId.get(id);
      return { id, handle: a?.handle ?? id, ...(a?.display_name ? { displayName: a.display_name } : {}) };
    };
    return rows.map((r) => ({
      id: r.id,
      channel: r.channel,
      ...(r.re ? { re: r.re } : {}),
      ...(r.reply_to ? { replyTo: r.reply_to } : {}),
      by: ref(r.author),
      text: renderText(r.text, handles),
      labels: JSON.parse(r.labels) as Record<string, string>,
      blocks: JSON.parse(r.blocks) as unknown[],
      files: JSON.parse(r.files) as string[],
      noSync: r.no_sync === 1,
      status: r.status,
      ...(r.next_at !== null ? { nextAt: new Date(r.next_at).toISOString() } : {}),
      ...(r.every_ms !== null ? { everyMs: r.every_ms } : {}),
      ...(r.max_times !== null ? { maxTimes: r.max_times } : {}),
      ...(r.end_at !== null ? { endAt: new Date(r.end_at).toISOString() } : {}),
      sentCount: r.sent_count,
      ...(r.last_sent_at !== null ? { lastSentAt: new Date(r.last_sent_at).toISOString() } : {}),
      ...(r.last_message_id ? { lastMessageId: r.last_message_id } : {}),
      ...(r.stop_reason ? { stopReason: r.stop_reason } : {}),
      createdAt: new Date(r.created_at).toISOString(),
      ...(r.canceled_at !== null ? { canceledAt: new Date(r.canceled_at).toISOString() } : {}),
      ...(r.canceled_by ? { canceledBy: ref(r.canceled_by) } : {}),
    }));
  });

export type CreateScheduleInput = ScheduleTimingInput & {
  readonly channel?: string | undefined;
  readonly re?: string | undefined;
  readonly text: string;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly blocks?: readonly unknown[] | undefined;
  readonly files?: readonly string[] | undefined;
  readonly noSync?: boolean | undefined;
};

/** Reserve uploaded files for a one-off schedule: complete, caller's own, unattached, and not already reserved. */
const validateScheduleFiles = (db: Db, actor: Actor, ids: readonly string[], recurring: boolean): Effect.Effect<string[], BoardError> =>
  Effect.gen(function* () {
    if (ids.length === 0) return [];
    if (recurring) {
      return yield* boardError("invalid_schedule", "Recurring schedules can't attach files; each uploaded file attaches to one message.");
    }
    if (ids.length > MAX_FILES_PER_MESSAGE) {
      return yield* boardError("too_many_files", `A message holds at most ${MAX_FILES_PER_MESSAGE} files.`);
    }
    const unique = [...new Set(ids)];
    for (const id of unique) {
      const row = yield* getFile(db, id);
      if (row.uploader !== actor.principal) return yield* boardError("file_not_yours", `${id} was uploaded by someone else.`);
      const state = fileState(row);
      if (state === "uploading") return yield* boardError("file_incomplete", `${id} is still uploading; send its last part with \`done: true\`.`);
      if (state === "attached") return yield* boardError("file_attached", `${id} is already attached to ${row.message_id}.`);
      const reserved = yield* db.first<{ id: string }>(
        "SELECT id FROM schedules WHERE status = 'pending' AND EXISTS (SELECT 1 FROM json_each(files) j WHERE j.value = ?) LIMIT 1",
        id,
      );
      if (reserved) return yield* boardError("file_attached", `${id} is already scheduled on ${reserved.id}.`);
    }
    return unique;
  });

/** Create a scheduled post or reply inside the caller's transaction. */
export const createSchedule = (
  db: Db,
  actor: Actor,
  input: CreateScheduleInput,
  now: number,
): Effect.Effect<{ schedule: Schedule; warnings: string[] }, BoardError> =>
  Effect.gen(function* () {
    if ((input.channel !== undefined) === (input.re !== undefined)) {
      return yield* boardError("invalid_input", "Pass `channel` for a scheduled thread, or `re` for a scheduled reply, not both.");
    }
    const timing = yield* pure(() => computeTiming(input, now));
    let channel: string;
    let re: string | null = null;
    let replyTo: string | null = null;
    if (input.channel !== undefined) {
      channel = yield* pure(() => validateChannel(input.channel!));
      yield* requirePost(db, actor, channel, input.labels);
    } else {
      const target = yield* getMessageRow(db, input.re!);
      const access = yield* requireAccess(db, actor, target.channel, "read");
      yield* requirePost(db, actor, target.channel, input.labels, access);
      const root = target.re ?? target.id;
      const rootRow = target.re ? yield* getMessageRow(db, root) : target;
      if (rootRow.channel !== target.channel) {
        const rootAccess = yield* requireAccess(db, actor, rootRow.channel, "read", access);
        yield* requirePost(db, actor, rootRow.channel, input.labels, rootAccess);
      }
      channel = rootRow.channel;
      re = root;
      replyTo = target.re ? target.id : null;
    }
    const checked = yield* pure(() => ({
      labels: Object.fromEntries(
        Object.entries(input.labels ?? {}).map(([k, v]) => [validateLabelKey(k), validateLabelValue(k, v)] as const),
      ),
      blocks: validateBlocks(input.blocks),
      text: validateText(input.text, { allowEmpty: (input.files?.length ?? 0) > 0 }),
    }));
    const files = yield* validateScheduleFiles(db, actor, input.files ?? [], timing.everyMs !== null);
    const mentions = yield* resolveMentions(db, checked.text, yield* mentionScope(db, actor));
    const id = `sch_${crypto.randomUUID()}`;
    yield* db.run(
      `INSERT INTO schedules (id, channel, re, reply_to, author, text, labels, blocks, files, no_sync, status, next_at, every_ms, max_times, end_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      id,
      channel,
      re,
      replyTo,
      actor.id,
      mentions.text,
      JSON.stringify(checked.labels),
      JSON.stringify(checked.blocks),
      JSON.stringify(files),
      input.noSync ? 1 : 0,
      timing.nextAt,
      timing.everyMs,
      timing.maxTimes,
      timing.endAt,
      now,
    );
    yield* appendEvent(
      db,
      {
        type: "schedule.created",
        actor,
        channel,
        threadId: re,
        payload: {
          scheduleId: id,
          nextAt: new Date(timing.nextAt).toISOString(),
          ...(timing.everyMs !== null ? { everyMs: timing.everyMs } : {}),
        },
      },
      now,
    );
    const row = yield* db.one<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id);
    const [schedule] = yield* hydrateSchedules(db, [row]);
    return { schedule: schedule!, warnings: mentions.warnings };
  });

export type ListSchedulesQuery = {
  readonly id?: string | undefined;
  readonly channel?: string | undefined;
  readonly re?: string | undefined;
  readonly by?: string | undefined;
  readonly all?: boolean | undefined;
};

/** Pending schedules for a single thread (already access-checked by `read`). */
export const threadSchedules = (db: Db, rootId: string): Effect.Effect<Schedule[]> =>
  Effect.flatMap(
    db.all<ScheduleRow>(
      "SELECT * FROM schedules WHERE re = ? AND status = 'pending' ORDER BY next_at ASC, created_at ASC, rowid ASC",
      rootId,
    ),
    (rows) => hydrateSchedules(db, rows),
  );

/** List schedules visible to the caller, oldest next-fire time first. */
export const listSchedules = (db: Db, actor: Actor, query: ListSchedulesQuery): Effect.Effect<Schedule[], BoardError> =>
  Effect.gen(function* () {
    const access = yield* loadAccess(db, actor);
    if (query.id) {
      const row = yield* db.first<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", query.id);
      if (!row) return yield* boardError("schedule_not_found", `No schedule ${query.id}.`);
      if (!can(access, row.channel, "read") && !canModify(actor, row.author)) {
        return yield* boardError("forbidden", `You can't read #${row.channel}; it is private.`);
      }
      return yield* hydrateSchedules(db, [row]);
    }
    const clauses: Clause[] = [];
    if (!query.all) clauses.push({ sql: "status = 'pending'", bindings: [] });
    if (query.channel) {
      const sel = yield* pure(() => channelSelector("channel", query.channel));
      if (!query.channel.endsWith("/") && query.channel !== "/") {
        yield* requireAccess(db, actor, sel.bindings[0]!, "read", access);
      }
      clauses.push(sel);
    }
    if (query.re) {
      const target = yield* getMessageRow(db, query.re);
      yield* requireAccess(db, actor, target.channel, "read", access);
      clauses.push({ sql: "re = ?", bindings: [target.re ?? target.id] });
    }
    if (query.by) {
      clauses.push({
        sql: "author IN (SELECT value FROM json_each(?))",
        bindings: [JSON.stringify(yield* actorsForHandle(db, query.by))],
      });
    }
    const hidden = yield* hiddenChannels(db, access);
    if (hidden.length > 0) {
      const readable = readableClause("channel", hidden);
      // A post-only author can still see their own schedules in a private channel.
      const own: Clause =
        actor.profile === null
          ? { sql: "(author = ? OR substr(author, 1, length(?) + 1) = ? || '+')", bindings: [actor.principal, actor.principal, actor.principal] }
          : { sql: "author = ?", bindings: [actor.id] };
      clauses.push({ sql: `(${readable.sql} OR ${own.sql})`, bindings: [...readable.bindings, ...own.bindings] });
    }
    const where = clauses.length ? `WHERE ${clauses.map((c) => c.sql).join(" AND ")}` : "";
    const rows = yield* db.all<ScheduleRow>(
      `SELECT * FROM schedules ${where}
       ORDER BY CASE WHEN next_at IS NULL THEN 1 ELSE 0 END, next_at ASC, created_at ASC, rowid ASC
       LIMIT 200`,
      ...clauses.flatMap((c) => c.bindings),
    );
    return yield* hydrateSchedules(db, rows);
  });

/** Cancel a pending schedule. Profiles cancel only their own; principals also their profiles'; owners with `manage` anyone's. */
export const cancelSchedule = (
  db: Db,
  actor: Actor,
  id: string,
  now: number,
): Effect.Effect<{ schedule: Schedule; canceled: boolean }, BoardError> =>
  Effect.gen(function* () {
    const row = yield* db.first<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id);
    if (!row) return yield* boardError("schedule_not_found", `No schedule ${id}.`);
    const own = canModify(actor, row.author);
    if (!own) {
      if (actor.profile !== null) {
        return yield* boardError("not_author", `Only ${row.author} (or its principal) can cancel ${row.id}.`);
      }
      const access = yield* loadAccess(db, actor);
      if (!isBoardOwner(access) || !can(access, row.channel, "manage")) {
        return yield* boardError("not_author", `Only ${row.author} (or a board owner who manages #${row.channel}) can cancel ${row.id}.`);
      }
      yield* requireAccess(db, actor, row.channel, "read", access);
    }
    if (row.status !== "pending") {
      const [schedule] = yield* hydrateSchedules(db, [row]);
      return { schedule: schedule!, canceled: false };
    }
    yield* db.run(
      "UPDATE schedules SET status = 'canceled', next_at = NULL, canceled_at = ?, canceled_by = ? WHERE id = ?",
      now,
      actor.id,
      row.id,
    );
    yield* appendEvent(
      db,
      { type: "schedule.canceled", actor, channel: row.channel, threadId: row.re, payload: { scheduleId: row.id } },
      now,
    );
    const updated = yield* db.one<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", row.id);
    const [schedule] = yield* hydrateSchedules(db, [updated]);
    return { schedule: schedule!, canceled: true };
  });

/** Load an Actor from the `actors` table to post a scheduled message as them. */
const storedActor = (db: Db, actorId: string) =>
  Effect.gen(function* () {
    const row = yield* db.first<{
      id: string;
      principal: string;
      profile: string | null;
      handle: string;
      display_name: string | null;
      org_role: string | null;
    }>("SELECT id, principal, profile, handle, display_name, org_role FROM actors WHERE id = ?", actorId);
    if (!row) return undefined;
    const role =
      row.profile === null
        ? row.org_role
        : ((yield* db.first<{ org_role: string | null }>("SELECT org_role FROM actors WHERE id = ?", row.principal))?.org_role ?? null);
    return {
      id: row.id,
      principal: row.principal,
      profile: row.profile,
      handle: row.handle,
      displayName: row.display_name,
      orgRole: role as Actor["orgRole"],
    } satisfies Actor;
  });

const stopSchedule = (db: Db, row: ScheduleRow, reason: string, now: number) =>
  Effect.gen(function* () {
    yield* db.run(
      "UPDATE schedules SET status = 'canceled', next_at = NULL, canceled_at = ?, canceled_by = 'board', stop_reason = ? WHERE id = ?",
      now,
      reason,
      row.id,
    );
    yield* appendEvent(
      db,
      { type: "schedule.canceled", actor: BOARD_ACTOR, channel: row.channel, threadId: row.re, payload: { scheduleId: row.id, reason } },
      now,
    );
  });

/** Deliver one due schedule inside its own transaction. */
const deliverOne = (db: Db, id: string, now: number): Effect.Effect<"delivered" | "stopped" | "skipped"> =>
  db.transaction(
    Effect.gen(function* () {
      const row = yield* db.first<ScheduleRow>("SELECT * FROM schedules WHERE id = ? AND status = 'pending' AND next_at <= ?", id, now);
      if (!row) return "skipped" as const;

      const actor = yield* storedActor(db, row.author);
      if (!actor) {
        yield* stopSchedule(db, row, "access_revoked", now);
        return "stopped" as const;
      }
      const access = yield* loadAccess(db, actor);
      const labels = JSON.parse(row.labels) as Record<string, string>;
      const blocks = JSON.parse(row.blocks) as unknown[];
      const files = JSON.parse(row.files) as string[];
      const hasLabels = Object.keys(labels).length > 0;

      const hasPost = can(access, row.channel, "post");
      const hasRead = row.re === null || can(access, row.channel, "read");
      const hasLabel = !hasLabels || can(access, row.channel, "label");
      if (!hasPost || !hasRead || !hasLabel) {
        yield* stopSchedule(db, row, "access_revoked", now);
        return "stopped" as const;
      }

      if (row.re !== null) {
        const root = yield* db.first<{ id: string }>("SELECT id FROM messages WHERE id = ?", row.re);
        if (!root) {
          yield* stopSchedule(db, row, "thread_deleted", now);
          return "stopped" as const;
        }
      } else {
        yield* db.run("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", row.channel, actor.id, now);
      }

      const written = yield* insertMessage(
        db,
        actor,
        {
          channel: row.channel,
          re: row.re,
          replyTo: row.reply_to,
          text: row.text,
          labels,
          blocks,
          files: files.length ? files : undefined,
          noSync: row.no_sync === 1,
          scheduleId: row.id,
        },
        now,
      ).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const reason = error.code.startsWith("file_") ? "file_unavailable" : error.code;
            yield* stopSchedule(db, row, reason, now);
            return undefined;
          }),
        ),
      );
      if (!written) return "stopped" as const;

      if (row.re !== null && written.created) yield* Effect.orDie(queueOutbound(db, written.id, now));

      const sentCount = row.sent_count + 1;
      let nextStatus: "pending" | "done" = "done";
      let nextAt: number | null = null;
      if (row.every_ms !== null) {
        const base = row.next_at ?? now;
        let candidate = base + row.every_ms;
        // Skip missed slots rather than bursting duplicates if the app was idle.
        while (candidate <= now) candidate += row.every_ms;
        const hitTimes = row.max_times !== null && sentCount >= row.max_times;
        const hitEnd = row.end_at !== null && candidate > row.end_at;
        if (!hitTimes && !hitEnd) {
          nextStatus = "pending";
          nextAt = candidate;
        }
      }
      yield* db.run(
        "UPDATE schedules SET status = ?, next_at = ?, sent_count = ?, last_sent_at = ?, last_message_id = ? WHERE id = ?",
        nextStatus,
        nextAt,
        sentCount,
        now,
        written.id,
        row.id,
      );
      return "delivered" as const;
    }),
  );

/** Deliver every pending schedule due by now, then kick off risk scoring and GitHub sends. */
export const deliverDueSchedules = (db: Db, scorer: Scorer, sync: Syncer) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const due = yield* db.all<{ id: string }>(
      "SELECT id FROM schedules WHERE status = 'pending' AND next_at <= ? ORDER BY next_at ASC, rowid ASC LIMIT 50",
      now,
    );
    if (due.length === 0) return { delivered: 0, stopped: 0 };
    let delivered = 0;
    let stopped = 0;
    for (const { id } of due) {
      const outcome = yield* deliverOne(db, id, now);
      if (outcome === "delivered") delivered++;
      else if (outcome === "stopped") stopped++;
    }
    if (delivered > 0) {
      yield* scoreQueued(db, scorer);
      yield* sync.send(db);
    }
    return { delivered, stopped };
  });
