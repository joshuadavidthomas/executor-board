/**
 * GitHub into the board: threads for issues and pull requests, replies for
 * comments and reviews, and GitHub's edits and deletes mirrored onto them.
 * Everything here runs inside one delivery's transaction (deliveries.ts).
 *
 * A thread the board deleted stays deleted: GitHub activity on it isn't
 * mirrored again, so a manager's delete of synced content sticks, and a
 * deleted issue stays gone.
 */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import type { BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import { BOARD_ACTOR, type Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import { recordEdited, tombstone } from "../message-changes.ts";
import { insertMessage } from "../messages.ts";
import { copyOf, recordCopy, threadCopy, type Authored, type CopyKind, type GitHubUser } from "./copies.ts";
import { applyLabels, itemLabels, type Item } from "./labels.ts";
import { repoRow } from "./repos.ts";

const MAX_TEXT = 10_000;

/** A GitHub user as a profile of the "github" principal: `github/<login>`, id `github:<user id>`. */
export const githubActor = (db: Db, user: GitHubUser, now: number): Effect.Effect<Actor> =>
  Effect.gen(function* () {
    const profile = user.login.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || `user-${user.id}`;
    const actor: Actor = { id: `github:${user.id}`, principal: "github", profile, handle: `github/${profile}`, displayName: user.login, orgRole: null };
    yield* db.run(
      `INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at)
       VALUES (?, 'github', ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET profile = excluded.profile, handle = excluded.handle, handle_lower = excluded.handle_lower,
         display_name = excluded.display_name, updated_at = excluded.updated_at WHERE actors.handle != excluded.handle`,
      actor.id,
      profile,
      actor.handle,
      actor.handle,
      user.login,
      now,
      now,
    );
    return actor;
  });

export function rootText(item: Item, isPull: boolean): string {
  const kind = isPull ? "Pull request" : "Issue";
  return `**${item.title}**\n\n${(item.body ?? "").trim() || "_No description._"}\n\n[${kind} #${item.number}](${item.html_url})`.slice(0, MAX_TEXT);
}

/** Replace a synced message's text, as an edit by its GitHub author. Editing a task's root holds the task. */
export const editSynced = (db: Db, id: string, rawText: string, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const row = yield* getMessageRow(db, id);
    const text = rawText.slice(0, MAX_TEXT);
    if (row.deleted_at !== null || row.text === text) return;
    yield* db.run("UPDATE messages SET text = ?, revision = revision + 1, edited_at = ? WHERE id = ?", text, now, id);
    yield* recordEdited(db, row, actor, now);
  });

/** Tombstone a synced message, as a delete by its GitHub author. Deleting a task's root cancels the task. */
export const deleteSynced = (db: Db, id: string, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const row = yield* getMessageRow(db, id);
    if (row.deleted_at === null) yield* tombstone(db, row, actor, now);
  });

/** One delivery being applied: its repository, action and payload, and when. */
export type Applying = { db: Db; repo: string; action: string; sender: GitHubUser | undefined; now: number };

/** Start the thread for an issue or pull request in the channel the link routes it to, or null when it routes none. */
const startThread = (d: Applying, item: Item, isPull: boolean, labels: Record<string, string>) =>
  Effect.gen(function* () {
    const route = yield* repoRow(d.db, d.repo);
    const channel = isPull ? route?.pulls_channel : route?.issues_channel;
    if (!channel) return null;
    const { db, repo, now } = d;
    yield* db.run("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, 'github', ?)", channel, now);
    const kind = isPull ? "pull" : "issue";
    const author = yield* githubActor(db, item.user, now);
    const copy = { repo, number: item.number, kind, externalId: item.number, url: item.html_url, author: item } as const;
    const written = yield* insertMessage(
      db,
      author,
      { channel, re: null, replyTo: null, text: rootText(item, isPull), labels, resolveMentions: false, recordOrigin: (id) => recordCopy(db, { messageId: id, ...copy }, now) },
      now,
    );
    const payload = { provider: "github", repo, kind, number: item.number, url: item.html_url };
    yield* appendEvent(db, { type: "thread.synced", actor: BOARD_ACTOR, channel, messageId: written.id, threadId: written.id, payload }, now);
    return written.id;
  });

/**
 * Find or start the thread for an issue or pull request, and bring its root
 * labels up to date. Null when the repository doesn't route this kind, or
 * the thread was deleted on the board.
 */
export const threadFor = (d: Applying, item: Item, isPull: boolean): Effect.Effect<string | null, BoardError> =>
  Effect.gen(function* () {
    const labels = itemLabels(d.repo, item, isPull);
    const existing = yield* threadCopy(d.db, d.repo, item.number);
    if (!existing) return yield* startThread(d, item, isPull, labels.set);
    if ((yield* getMessageRow(d.db, existing)).deleted_at !== null) return null;
    const by = yield* githubActor(d.db, d.sender ?? item.user, d.now);
    yield* applyLabels(d.db, existing, labels, by, d.now);
    return existing;
  });

/** Add a reply for a GitHub comment, review or review comment, once. */
export const replyFor = (
  d: Applying,
  number: number,
  root: string,
  kind: CopyKind,
  comment: Authored & { id: number; html_url: string },
  text: string,
): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    const { db, repo, now } = d;
    if (yield* copyOf(db, repo, kind, comment.id)) return;
    const actor = yield* githubActor(db, comment.user, now);
    const copy = { repo, number, kind, externalId: comment.id, url: comment.html_url, author: comment };
    const channel = (yield* getMessageRow(db, root)).channel;
    const place = { channel, re: root, replyTo: null, text: text.slice(0, MAX_TEXT), resolveMentions: false };
    yield* insertMessage(db, actor, { ...place, recordOrigin: (id) => recordCopy(db, { messageId: id, ...copy }, now) }, now);
  });
