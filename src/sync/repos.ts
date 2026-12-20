/** Linked repositories: which channels each syncs with, and how. */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import { BoardError } from "../errors.ts";
import type { TrustPolicy } from "../trust.ts";

const REPO = /^[a-z0-9-]+\/[a-z0-9._-]+$/;

export type RepoRow = {
  provider: string;
  repo: string;
  pulls_channel: string | null;
  issues_channel: string | null;
  send_replies: number;
  trust_policy: TrustPolicy;
  hook_id: number | null;
  hook_account: string | null;
  hook_error: string | null;
  created_by: string;
  created_at: number;
};

export const repoRow = (db: Db, repo: string) => db.first<RepoRow>("SELECT * FROM sync_repos WHERE provider = 'github' AND repo = ?", repo);

/** The channels a link syncs with, each once. */
export const repoChannels = (row: Pick<RepoRow, "pulls_channel" | "issues_channel">): string[] => [
  ...new Set([row.pulls_channel, row.issues_channel].filter((c): c is string => Boolean(c))),
];

/** "acme/web", from "acme/web", "Acme/Web", "https://github.com/acme/web.git" and the like. Throws `invalid_repo`. */
export function normalizeRepo(raw: string): string {
  const repo = raw.trim().toLowerCase().replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "");
  if (!REPO.test(repo)) throw new BoardError({ code: "invalid_repo", message: `Name a repository as owner/name: "${raw}".` });
  return repo;
}

/** The repository a delivery or a GitHub link names, lowercase. */
export const repoName = (fullName: string) => fullName.toLowerCase();

/** Every linked repository syncing with `channel`. */
export const reposIn = (db: Db, channel: string) =>
  Effect.map(
    db.all<{ repo: string }>("SELECT repo FROM sync_repos WHERE pulls_channel = ? OR issues_channel = ? ORDER BY repo", channel, channel),
    (rows) => rows.map((r) => r.repo),
  );
