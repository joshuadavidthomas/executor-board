/** GitHub's state on a synced thread's root, as labels (the spec's `pr`/`issue`, `state`, `review`, `head`, `tag.*`, `assignee.*`). */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import type { BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import type { GitHubUser } from "./copies.ts";

export type Item = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: GitHubUser;
  author_association?: string;
  state: string;
  labels?: ({ name: string } | string)[];
  assignees?: GitHubUser[];
  // pull requests
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  head?: { sha: string };
  pull_request?: { merged_at?: string | null };
};

/** A GitHub label or login as a label-key segment. */
function keyPart(raw: string, room: number): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/^[^a-z0-9]+|-+$/g, "")
      .slice(0, room) || "x"
  );
}

// eslint-disable-next-line no-control-regex
const labelValue = (raw: string) => raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);

/** A pull request's state label. */
function pullState(item: Item): string {
  if (item.merged || item.merged_at || item.pull_request?.merged_at) return "merged";
  if (item.state === "closed") return "closed";
  return item.draft ? "draft" : "open";
}

/** The spec's root labels for an issue or a pull request, and the prefixes they replace. */
export function itemLabels(repo: string, item: Item, isPull: boolean) {
  const set: Record<string, string> = isPull
    ? { pr: `${repo}#${item.number}`, state: pullState(item) }
    : { issue: `${repo}#${item.number}`, state: item.state === "closed" ? "closed" : "open" };
  if (isPull && item.head?.sha) set["head"] = item.head.sha;
  const replace: string[] = [];
  if (item.labels) {
    replace.push("tag.");
    for (const l of item.labels) {
      const name = typeof l === "string" ? l : l.name;
      set[`tag.${keyPart(name, 60)}`] = labelValue(name);
    }
  }
  if (item.assignees) {
    replace.push("assignee.");
    for (const a of item.assignees) set[`assignee.${keyPart(a.login, 55)}`] = labelValue(a.login);
  }
  return { set, replace };
}

/**
 * Make the root's labels match: set `set`, and remove keys under each of
 * `replacePrefixes` that `set` doesn't name, and every key in `unset`.
 * Records `labels.changed` when anything changed.
 */
export const applyLabels = (
  db: Db,
  id: string,
  change: { set: Record<string, string>; replace?: string[]; unset?: string[] },
  actor: Actor,
  now: number,
): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    const row = yield* getMessageRow(db, id);
    const current = new Map((yield* db.all<{ key: string; value: string }>("SELECT key, value FROM labels WHERE message_id = ?", id)).map((l) => [l.key, l.value]));
    const changedSet: Record<string, string> = {};
    for (const [key, value] of Object.entries(change.set)) {
      if (current.get(key) === value) continue;
      yield* db.run(
        "INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?) ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value",
        id,
        key,
        value,
      );
      changedSet[key] = value;
    }
    const removed: string[] = [];
    for (const key of current.keys()) {
      const stale = (change.unset ?? []).includes(key) || (change.replace ?? []).some((p) => key.startsWith(p) && !(key in change.set));
      if (!stale) continue;
      yield* db.run("DELETE FROM labels WHERE message_id = ? AND key = ?", id, key);
      removed.push(key);
    }
    if (!Object.keys(changedSet).length && !removed.length) return;
    const previous = Object.fromEntries([...Object.keys(changedSet), ...removed].filter((k) => current.has(k)).map((k) => [k, current.get(k)!]));
    yield* appendEvent(
      db,
      { type: "labels.changed", actor, channel: row.channel, messageId: id, threadId: row.re ?? row.id, payload: { set: changedSet, unset: removed, previous } },
      now,
    );
  });
