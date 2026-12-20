/**
 * Which board message is which GitHub item (`sync_copies`), and finding a
 * thread by its GitHub link.
 */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import { boardError, type BoardError } from "../errors.ts";

export type CopyKind = "issue" | "pull" | "comment" | "review" | "review_comment";

export type GitHubUser = { id: number; login: string; type?: string | undefined };

/** Who wrote an inbound item, as GitHub describes them: trust is computed from this. */
export type Authored = { user: GitHubUser; author_association?: string | undefined };

export type Copy = {
  messageId: string;
  repo: string;
  number: number;
  kind: CopyKind;
  externalId: number;
  url?: string | null | undefined;
  author?: Authored | undefined;
};

const isBot = (user: GitHubUser) => user.type === "Bot" || user.login.toLowerCase().endsWith("[bot]");

/** Record a copy once; a second record of the same item is ignored. */
export const recordCopy = (db: Db, copy: Copy, now: number) => {
  const user = copy.author?.user;
  return db.run(
    `INSERT OR IGNORE INTO sync_copies (message_id, provider, repo, number, kind, external_id, url, created_at,
       author_login, author_association, author_bot)
     VALUES (?, 'github', ?, CAST(? AS INTEGER), ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?)`,
    copy.messageId,
    copy.repo,
    copy.number,
    copy.kind,
    copy.externalId,
    copy.url ?? null,
    now,
    user?.login ?? null,
    copy.author?.author_association?.toUpperCase() ?? null,
    user && isBot(user) ? 1 : 0,
  );
};

/** The board message that is this GitHub item, if any. */
export const copyOf = (db: Db, repo: string, kind: CopyKind, externalId: number) =>
  Effect.map(
    db.first<{ message_id: string }>(
      "SELECT message_id FROM sync_copies WHERE provider = 'github' AND repo = ? AND kind = ? AND external_id = CAST(? AS INTEGER)",
      repo,
      kind,
      externalId,
    ),
    (row) => row?.message_id,
  );

/** The thread root for an issue or pull request, if it was synced. */
export const threadCopy = (db: Db, repo: string, number: number) =>
  Effect.map(
    db.first<{ message_id: string }>(
      "SELECT message_id FROM sync_copies WHERE provider = 'github' AND repo = ? AND number = CAST(? AS INTEGER) AND kind IN ('issue', 'pull')",
      repo,
      number,
    ),
    (row) => row?.message_id,
  );

const ANCHORS: [RegExp, CopyKind][] = [
  [/^#issuecomment-(\d+)$/, "comment"],
  [/^#discussion_r(\d+)$/, "review_comment"],
  [/^#pullrequestreview-(\d+)$/, "review"],
];

/** The board message a GitHub link points at, or undefined if it isn't synced. Fails `invalid_link` for what isn't a github.com link. */
export const messageForLink = (db: Db, raw: string): Effect.Effect<string | undefined, BoardError> =>
  Effect.gen(function* () {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return yield* boardError("invalid_link", `Not a link: "${raw}".`);
    }
    if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
      return yield* boardError("invalid_link", `Only github.com links name synced threads: "${raw}".`);
    }
    const match = /^\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)/.exec(url.pathname);
    if (!match) return undefined;
    const repo = match[1]!.toLowerCase();
    for (const [pattern, kind] of ANCHORS) {
      const id = pattern.exec(url.hash)?.[1];
      if (id) return yield* copyOf(db, repo, kind, Number(id));
    }
    return yield* threadCopy(db, repo, Number(match[3]));
  });
