/**
 * Reading the event log: which events a caller sees and which match their
 * filters, and events as tools return them. Each read runs in its own
 * transaction (`readAs`); `wait` polls between them holding none.
 */
import { Effect } from "effect";
import { can, hiddenChannels, loadAccess, readableClause, readsEverything, type Access } from "./access.ts";
import type { Db } from "./db.ts";
import { boardError, pure, type BoardError } from "./errors.ts";
import { getMessageRow, hydrate, messageRows, provenanceOf, type Message, type Provenance, type Viewer } from "./hydrate.ts";
import { actorsForHandle, type Actor } from "./identity.ts";
import { encodeCursor } from "./log.ts";
import { wakeDeferredSql } from "./risk/queue.ts";
import { channelSelector, labelFilterSql, parseLabelFilter, type Clause } from "./selectors.ts";
import type { Event } from "./shapes/events.ts";
import { trustedSql, type MessageTrust } from "./trust.ts";

export type EventFilters = {
  all?: boolean | undefined;
  channel?: string | undefined;
  thread?: string | undefined;
  types?: readonly string[] | undefined;
  label?: readonly string[] | undefined;
  by?: string | undefined;
  mentions?: boolean | undefined;
  excludeSelf?: boolean | undefined;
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
  principal: string | null;
  profile: string | null;
};

export type Visibility = { hidden: string[]; all: boolean; canRead: (channel: string) => boolean };

/** What the caller can see in the event log, as grants are now. */
export const visibility = (db: Db, access: Access): Effect.Effect<Visibility> =>
  Effect.map(hiddenChannels(db, access), (hidden) => ({ hidden, all: readsEverything(access), canRead: (c) => can(access, c, "read") }));

export const visibilityOf = (db: Db, actor: Actor) => Effect.flatMap(loadAccess(db, actor), (access) => visibility(db, access));

/** A label filter over events, matching either side of a change. */
function eventLabelClause(raw: string, now: number): Clause {
  const { key, values } = parseLabelFilter(raw);
  const valuesJson = JSON.stringify(values ?? []);
  const anyValue = values === null ? "*" : "";
  // The message, or its thread's root, carries the label now.
  const current = labelFilterSql(raw, ["e.message_id", "e.thread_id"], now);
  // A labels.changed event matches when it set the label to a matching value,
  // or changed or removed a matching value (`previous`).
  const changed = `(e.type = 'labels.changed' AND (
      EXISTS (SELECT 1 FROM json_each(e.payload, '$.set') s WHERE s.key = ? AND (? = '*' OR s.value IN (SELECT value FROM json_each(?))))
      OR EXISTS (SELECT 1 FROM json_each(e.payload, '$.previous') p WHERE p.key = ? AND (? = '*' OR p.value IN (SELECT value FROM json_each(?))))
      OR (json_type(e.payload, '$.previous') IS NULL AND EXISTS (SELECT 1 FROM json_each(e.payload, '$.unset') u WHERE u.value = ?))))`;
  const changedBindings = [key, anyValue, valuesJson, key, anyValue, valuesJson, key];
  if (key !== "board.task") return { sql: `(${current.sql} OR ${changed})`, bindings: [...current.bindings, ...changedBindings] };
  // Task events match by the state the task moved from or into.
  return {
    sql: `(CASE WHEN e.type LIKE 'task.%' THEN (? = '*' OR json_extract(e.payload, '$.state') IN (SELECT value FROM json_each(?))
              OR json_extract(e.payload, '$.from') IN (SELECT value FROM json_each(?)))
           ELSE (${current.sql} OR ${changed}) END)`,
    bindings: [anyValue, valuesJson, valuesJson, ...current.bindings, ...changedBindings],
  };
}

/** Events about new or changed content, which a profile's `wait` skips while they wake no agent. */
const WAKES = ["message.posted", "message.edited", "thread.synced"].map((t) => `'${t}'`).join(", ");

/** The clauses that pick events: where they are, what they are, and who caused them. */
const eventClauses = (db: Db, me: Actor, filters: EventFilters, seen: Visibility, now: number) =>
  Effect.gen(function* () {
    const clauses: Clause[] = [yield* pure(() => channelSelector("e.channel", filters.channel))];
    // Events about messages arrive only from channels the caller can read;
    // events without a message, such as channel.created, need every channel.
    if (!seen.all) {
      const readable = readableClause("e.channel", seen.hidden);
      clauses.push({ sql: `(e.message_id IS NOT NULL AND ${readable.sql})`, bindings: readable.bindings });
    }
    if (filters.thread) {
      const row = yield* getMessageRow(db, filters.thread);
      if (!seen.canRead(row.channel)) return yield* boardError("message_not_found", `No message ${filters.thread}.`);
      clauses.push({ sql: "e.thread_id = ?", bindings: [row.re ?? row.id] });
    }
    if (filters.types?.length) clauses.push({ sql: "e.type IN (SELECT value FROM json_each(?))", bindings: [JSON.stringify(filters.types)] });
    // Bookkeeping: ask for it by type, or with `all`.
    else if (!filters.all) clauses.push({ sql: "e.type NOT IN ('task.renewed', 'message.synced')", bindings: [] });
    for (const raw of filters.label ?? []) clauses.push(yield* pure(() => eventLabelClause(raw, now)));
    if (filters.by) clauses.push({ sql: "e.actor IN (SELECT value FROM json_each(?))", bindings: [JSON.stringify(yield* actorsForHandle(db, filters.by))] });
    if (filters.mentions) {
      const sql = "e.type = 'message.posted' AND EXISTS (SELECT 1 FROM mentions x WHERE x.message_id = e.message_id AND x.actor = ?)";
      clauses.push({ sql, bindings: [me.id] });
    }
    if (filters.excludeSelf) clauses.push({ sql: "e.actor != ?", bindings: [me.id] });
    return clauses;
  });

/** What wakes no profile: untrusted GitHub content, and a message whose wake waits on its risk score. */
const skipUnwoken = (): Clause[] => [
  { sql: `(e.type NOT IN (${WAKES}) OR e.message_id IS NULL OR ${trustedSql("e.message_id")})`, bindings: [] },
  { sql: `(e.type NOT IN (${WAKES}) OR e.message_id IS NULL OR NOT ${wakeDeferredSql("e.message_id")})`, bindings: [] },
];

/**
 * Events after a seq that match the filters, oldest first. A label filter
 * also matches the labels.changed event that sets, changes or removes a
 * matching label. A label on a thread's root matches the whole thread.
 */
export const matchingEvents = (
  db: Db,
  me: Actor,
  after: number,
  filters: EventFilters,
  limit: number,
  seen: Visibility,
  now: number,
  skipUntrusted = false,
): Effect.Effect<EventRow[], BoardError> =>
  Effect.gen(function* () {
    const clauses = [...(yield* eventClauses(db, me, filters, seen, now)), ...(skipUntrusted ? skipUnwoken() : [])];
    return yield* db.all<EventRow>(
      `SELECT e.seq, e.type, e.channel, e.message_id, e.thread_id, e.actor, e.payload, e.created_at, a.handle, a.display_name, a.principal, a.profile
       FROM events e LEFT JOIN actors a ON a.id = e.actor
       WHERE e.seq > ? AND ${clauses.map((c) => c.sql).join(" AND ")}
       ORDER BY e.seq LIMIT CAST(? AS INTEGER)`,
      after,
      ...clauses.flatMap((c) => c.bindings),
      limit,
    );
  });

/**
 * Who caused an event; a GitHub user's change carries where its message came
 * from, and the message's trust when its author caused it.
 */
const eventProvenance = (r: EventRow, message: Message | undefined): Provenance => {
  const github = message?.provenance.origin === "github" ? message.provenance : undefined;
  const { trust, trustReason } = github ?? {};
  const own = trust && trustReason && message?.by.id === r.actor ? ({ trust, trustReason } as MessageTrust) : undefined;
  return provenanceOf({ id: r.actor, principal: r.principal, profile: r.profile }, message?.revision ?? 0, github, own);
};

/** Events as `viewer` may read them, each with its message. */
export const eventsOut = (db: Db, rows: EventRow[], viewer: Viewer): Effect.Effect<Event[]> =>
  Effect.gen(function* () {
    const ids = [...new Set(rows.flatMap((r) => (r.message_id ? [r.message_id] : [])))];
    const hydrated = yield* hydrate(db, yield* messageRows(db, "id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)), viewer);
    const messages = new Map(hydrated.map((m) => [m.id, m]));
    return rows.map((r) => eventOut(r, r.message_id ? messages.get(r.message_id) : undefined));
  });

const eventOut = (r: EventRow, message: Message | undefined): Event => ({
  cursor: encodeCursor(r.seq),
  type: r.type,
  createdAt: new Date(r.created_at).toISOString(),
  actor: { id: r.actor, handle: r.handle ?? r.actor, ...(r.display_name ? { displayName: r.display_name } : {}) },
  ...(r.channel ? { channel: r.channel } : {}),
  ...(r.message_id ? { messageId: r.message_id } : {}),
  ...(r.thread_id ? { threadId: r.thread_id } : {}),
  payload: JSON.parse(r.payload) as Record<string, unknown>,
  ...(message ? { message } : {}),
  provenance: eventProvenance(r, message),
});
