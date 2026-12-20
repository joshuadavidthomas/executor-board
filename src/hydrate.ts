/**
 * Reading messages: rows into the Message tools return, with labels,
 * reactions, mentions, authors and provenance, in a few statements for any
 * number of rows, with files, risk scores, GitHub origins and trust, and
 * replies GitHub never took (sync/origins.ts).
 */
import { Clock, Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";
import { encodeCursor } from "./log.ts";
import { renderText } from "./mentions.ts";
import { riskOf, type RiskOut } from "./risk/policy.ts";
import { labelValueSql } from "./selectors.ts";
import type * as S from "./shapes.ts";
import { loadSyncParts, withheldFor, type Origin, type SyncParts } from "./sync/origins.ts";
import type { MessageTrust } from "./trust.ts";

export type ActorRef = typeof S.ActorRef.Type;
export type Author = typeof S.Author.Type;
export type Message = S.Message;
export type Provenance = S.Provenance;

export type MessageRow = {
  id: string;
  channel: string;
  re: string | null;
  reply_to: string | null;
  author: string;
  text: string;
  blocks: string;
  no_sync: number;
  revision: number;
  posted_seq: number;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  deleted_by: string | null;
};

const MESSAGE_COLUMNS =
  "id, channel, re, reply_to, author, text, blocks, no_sync, revision, posted_seq, created_at, edited_at, deleted_at, deleted_by";

export const getMessageRow = (db: Db, id: string): Effect.Effect<MessageRow, BoardError> =>
  Effect.flatMap(db.first<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`, id), (row) =>
    row ? Effect.succeed(row) : Effect.fail(boardError("message_not_found", `No message ${id}.`)),
  );

export const messageRows = (db: Db, where: string, ...bindings: (string | number | null)[]) =>
  db.all<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${where}`, ...bindings);

// ---------------------------------------------------------------------------
// Provenance: who wrote something and where it came from. Executor can't tell
// a person from an agent, so this names the identity that acted, never which.

/** The board's own actor id (BOARD_ACTOR in identity.ts). */
const SYSTEM_ACTOR_ID = "board";

/** Synced GitHub users, `github:<id>`. */
export const isExternalActor = (id: string) => id === "github" || id.startsWith("github:");

/**
 * Who wrote something and where it came from. GitHub content carries where
 * on GitHub (`origin`) and its trust; board content has neither.
 */
export function provenanceOf(
  actor: { id: string; principal?: string | null; profile?: string | null },
  revision: number,
  origin?: Partial<Origin>,
  trust?: MessageTrust,
): Provenance {
  const external = isExternalActor(actor.id);
  const actorKind = actor.id === SYSTEM_ACTOR_ID ? "system" : external ? "external" : actor.profile ? "profile" : "principal";
  const where = external
    ? {
        origin: "github",
        ...(origin?.repository ? { repository: origin.repository } : {}),
        ...(origin?.externalId ? { externalId: origin.externalId } : {}),
        ...(origin?.url ? { url: origin.url } : {}),
        ...(trust ?? {}),
      }
    : { origin: "board" };
  return { actorKind, ...where, actorId: actor.id, ...(actor.principal ? { principal: actor.principal } : {}), revision };
}

/** Group rows by their message, mapping each to a value, in row order. */
function byMessage<R extends { message_id: string }, V>(rows: R[], value: (row: R) => V): Map<string, V[]> {
  const out = new Map<string, V[]>();
  for (const row of rows) out.set(row.message_id, [...(out.get(row.message_id) ?? []), value(row)]);
  return out;
}

type ActorRow = { id: string; handle: string; display_name: string | null; principal: string; profile: string | null };

/** Actors by id, as a reference and as an author. */
const loadActors = (db: Db, ids: Set<string>) =>
  Effect.map(
    db.all<ActorRow>(
      "SELECT id, handle, display_name, principal, profile FROM actors WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify([...ids]),
    ),
    (rows) => {
      const actors = new Map<string, ActorRef>();
      const authors = new Map<string, Author>();
      for (const a of rows) {
        const ref = { id: a.id, handle: a.handle, ...(a.display_name ? { displayName: a.display_name } : {}) };
        actors.set(a.id, ref);
        authors.set(a.id, { ...ref, principal: a.principal, ...(a.profile ? { profile: a.profile } : {}) });
      }
      return { actors, authors };
    },
  );

/** A message's reactions, one entry per emoji in the order first used. */
function groupReactions(rows: { emoji: string; actor: string }[], handle: (id: string) => string): Message["reactions"] {
  const byEmoji = new Map<string, string[]>();
  for (const r of rows) byEmoji.set(r.emoji, [...(byEmoji.get(r.emoji) ?? []), r.actor]);
  return [...byEmoji].map(([emoji, by]) => ({ emoji, by: by.map(handle) }));
}

/**
 * Who a read is for, as an actor id. A profile (written with `as`, so an
 * agent by the board's convention) reads denounced GitHub content withheld;
 * a principal, or the board itself, reads everything.
 */
export type Viewer = string;

type FileOut = { id: string; name: string; contentType: string; size: number };

type Parts = SyncParts & {
  files: Map<string, FileOut[]>;
  risk: Map<string, RiskOut>;
  labels: Map<string, (readonly [string, string])[]>;
  reactions: Map<string, { emoji: string; actor: string }[]>;
  mentions: Map<string, string[]>;
  actors: Map<string, ActorRef>;
  authors: Map<string, Author>;
};

/** Labels, reactions, mentions and the actors they name, for a set of messages. */
const loadParts = (db: Db, rows: MessageRow[]): Effect.Effect<Parts> =>
  Effect.gen(function* () {
    const ids = JSON.stringify(rows.map((row) => row.id));
    const now = yield* Clock.currentTimeMillis;
    const labelRows = yield* db.all<{ message_id: string; key: string; value: string }>(
      `SELECT l.message_id, l.key, ${labelValueSql("l")} AS value FROM labels l
       WHERE l.message_id IN (SELECT value FROM json_each(?)) ORDER BY l.key`,
      now,
      ids,
    );
    const fileRows = yield* db.all<{ id: string; message_id: string; name: string; content_type: string; size: number }>(
      "SELECT id, message_id, name, content_type, size FROM files WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
      ids,
    );
    const reactionRows = yield* db.all<{ message_id: string; emoji: string; actor: string }>(
      "SELECT message_id, emoji, actor FROM reactions WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
      ids,
    );
    const mentionRows = yield* db.all<{ message_id: string; actor: string }>(
      "SELECT message_id, actor FROM mentions WHERE message_id IN (SELECT value FROM json_each(?))",
      ids,
    );
    const named = [
      ...rows.flatMap((row) => (row.deleted_by ? [row.author, row.deleted_by] : [row.author])),
      ...reactionRows.map((r) => r.actor),
      ...mentionRows.map((m) => m.actor),
    ];
    return {
      files: byMessage(fileRows, (f) => ({ id: f.id, name: f.name, contentType: f.content_type, size: f.size })),
      risk: yield* riskOf(db, rows),
      labels: byMessage(labelRows, (l) => [l.key, l.value] as const),
      reactions: byMessage(reactionRows, (r) => r),
      mentions: byMessage(mentionRows, (m) => m.actor),
      ...(yield* loadActors(db, new Set(named))),
      ...(yield* loadSyncParts(db, ids)),
    };
  });

function messageOut(row: MessageRow, parts: Parts, viewer: Viewer): Message {
  const deleted = row.deleted_at !== null;
  const ref = (id: string): ActorRef => parts.actors.get(id) ?? { id, handle: id };
  const handles = new Map([...parts.actors].map(([id, a]) => [id, a.handle]));
  const by = parts.authors.get(row.author) ?? { id: row.author, handle: row.author, principal: row.author };
  const trust = parts.trust.get(row.id);
  const provenance = provenanceOf(by, row.revision, parts.origins.get(row.id), trust);
  const withheld = withheldFor(viewer, trust);
  const syncError = parts.syncErrors.get(row.id);
  const risk = parts.risk.get(row.id);
  return {
    id: row.id,
    channel: row.channel,
    ...(row.re ? { re: row.re } : {}),
    ...(row.reply_to ? { replyTo: row.reply_to } : {}),
    by,
    // Every message that came in through sync is by a GitHub user.
    ...(isExternalActor(row.author) ? { from: "github" } : {}),
    text: deleted || withheld ? "" : renderText(row.text, handles),
    labels: Object.fromEntries(parts.labels.get(row.id) ?? []),
    reactions: groupReactions(parts.reactions.get(row.id) ?? [], (id) => ref(id).handle),
    mentions: (parts.mentions.get(row.id) ?? []).map(ref),
    blocks: deleted || withheld ? [] : (JSON.parse(row.blocks) as unknown[]),
    // A file is attached by the message's author, in the same write.
    files: deleted ? [] : (parts.files.get(row.id) ?? []).map((f) => ({ ...f, provenance })),
    ...(row.no_sync ? { noSync: true } : {}),
    ...(syncError ? { syncError } : {}),
    revision: row.revision,
    deleted,
    ...(deleted && row.deleted_by && row.deleted_by !== row.author ? { deletedBy: ref(row.deleted_by) } : {}),
    ...(withheld ? { withheld: true } : {}),
    cursor: encodeCursor(row.posted_seq),
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.edited_at ? { editedAt: new Date(row.edited_at).toISOString() } : {}),
    provenance,
    ...(risk ? { risk } : {}),
  };
}

/** Messages as `viewer` may read them, in row order. */
export const hydrate = (db: Db, rows: MessageRow[], viewer: Viewer): Effect.Effect<Message[]> =>
  rows.length === 0
    ? Effect.succeed([])
    : Effect.map(loadParts(db, rows), (parts) => rows.map((row) => messageOut(row, parts, viewer)));

export const hydrateOne = (db: Db, id: string, viewer: Viewer): Effect.Effect<Message, BoardError> =>
  Effect.flatMap(getMessageRow(db, id), (row) => Effect.map(hydrate(db, [row], viewer), (messages) => messages[0]!));
