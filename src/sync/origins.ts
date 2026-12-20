/**
 * What reading a message adds for sync, in three statements for any number
 * of rows: each inbound message's GitHub original, its trust, and each reply
 * GitHub never took (`syncError`).
 */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import { isProfileId } from "../identity.ts";
import { externalActorSql, trustOf, type MessageTrust } from "../trust.ts";

/** Where on GitHub a message came from, as provenance names it. */
export type Origin = { repository: string; externalId: string; url?: string };

export type SyncParts = {
  origins: Map<string, Origin>;
  trust: Map<string, MessageTrust>;
  syncErrors: Map<string, string>;
};

export const loadSyncParts = (db: Db, ids: string): Effect.Effect<SyncParts> =>
  Effect.gen(function* () {
    // `sync_copies` has no direction: a row is inbound when the message's author is a GitHub user.
    const copies = yield* db.all<{ message_id: string; repo: string; kind: string; external_id: number; url: string | null }>(
      `SELECT c.message_id, c.repo, c.kind, c.external_id, c.url FROM sync_copies c JOIN messages m ON m.id = c.message_id
       WHERE c.provider = 'github' AND ${externalActorSql("m.author")} AND c.message_id IN (SELECT value FROM json_each(?))`,
      ids,
    );
    // A later reply that reaches GitHub clears the error (outbound.ts).
    const failed = yield* db.all<{ message_id: string; last_error: string }>(
      `SELECT message_id, last_error FROM sync_outbox
       WHERE status = 'failed' AND last_error IS NOT NULL AND message_id IN (SELECT value FROM json_each(?))`,
      ids,
    );
    const origins = new Map(
      copies.map((c) => [c.message_id, { repository: c.repo, externalId: `${c.kind}:${c.external_id}`, ...(c.url ? { url: c.url } : {}) }]),
    );
    return {
      origins,
      trust: yield* trustOf(db, [...origins.keys()]),
      syncErrors: new Map(failed.map((r) => [r.message_id, r.last_error])),
    };
  });

/** Whether `viewer` reads this message's text and blocks withheld: a profile, reading denounced content. */
export const withheldFor = (viewer: string, trust: MessageTrust | undefined) => trust?.trust === "denounced" && isProfileId(viewer);
