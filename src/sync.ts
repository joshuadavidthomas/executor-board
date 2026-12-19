import {
  array,
  boolean,
  mutation,
  object,
  query,
  router,
  string,
  type MutationContext,
  type SqlReader,
  type Webhook,
  type WebhookContext,
} from "apps";
import { can, loadAccess, requireAccess, type Access } from "./access.js";
import { appendEvent, getMessageRow, hydrateOne, validateChannel } from "./board.js";
import { account, As, BOARD_ACTOR, type M, type Q } from "./common.js";
import { BoardError } from "./errors.js";
import { githubApi, verifySignature, type GitHubAccount } from "./github.js";
import { describeActor, ensureActor, type Actor } from "./identity.js";
import { emitPosted, insertMessage } from "./messages.js";
import { onRootDeleted, onRootEdited } from "./tasks.js";
import type { requirements } from "./requirements.js";
import { SyncCopies, SyncStatus } from "./schema.js";

// GitHub sync, as Vercel Board's sync spec describes it:
// - A repository maps to one board channel, or its pull requests and issues
//   to two. Each pull request and issue is one thread; comments, reviews and
//   inline review comments are replies.
// - GitHub's state lives on the thread's root as labels.
// - Nothing goes back to GitHub unless the link opts in with `sendReplies`,
//   and then only replies written on the board. A board thread never opens
//   an issue or a pull request.

const REPO = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const MARKER = /<!-- board:(msg_[0-9a-f-]+) -->/;
const MAX_ATTEMPTS = 5;

type RepoRow = {
  provider: string;
  repo: string;
  pulls_channel: string | null;
  issues_channel: string | null;
  send_replies: number;
  created_by: string;
  created_at: number;
};

type CopyKind = "issue" | "pull" | "comment" | "review" | "review_comment";

function githubAccount(ctx: { app: { accounts: unknown } }): GitHubAccount | undefined {
  const accounts = (ctx.app.accounts as { github?: readonly GitHubAccount[] }).github ?? [];
  return accounts[0];
}

function repoRow(sql: SqlReader, repo: string): RepoRow | undefined {
  return sql.exec<RepoRow>("SELECT * FROM sync_repos WHERE provider = 'github' AND repo = ?", repo).toArray()[0];
}

function recordCopy(
  sql: SqlReader,
  copy: { messageId: string; repo: string; number: number; kind: CopyKind; externalId: number; url?: string | null },
) {
  sql.exec(
    `INSERT OR IGNORE INTO sync_copies (message_id, provider, repo, number, kind, external_id, url, created_at)
     VALUES (?, 'github', ?, CAST(? AS INTEGER), ?, CAST(? AS INTEGER), ?, ?)`,
    copy.messageId,
    copy.repo,
    copy.number,
    copy.kind,
    copy.externalId,
    copy.url ?? null,
    Date.now(),
  );
}

function copyOf(sql: SqlReader, repo: string, kind: CopyKind, externalId: number): string | undefined {
  return sql
    .exec<{ message_id: string }>(
      "SELECT message_id FROM sync_copies WHERE provider = 'github' AND repo = ? AND kind = ? AND external_id = CAST(? AS INTEGER)",
      repo,
      kind,
      externalId,
    )
    .toArray()[0]?.message_id;
}

// ---------------------------------------------------------------------------
// Labels: GitHub's state on the thread's root.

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

/**
 * Make the root's labels match: set `set`, and remove keys under each of
 * `replacePrefixes` that `set` doesn't name. Records labels.changed.
 */
function applyLabels(sql: SqlReader, id: string, set: Record<string, string>, replacePrefixes: string[], unset: string[], actor: Actor) {
  const row = getMessageRow(sql, id);
  const current = new Map(
    sql
      .exec<{ key: string; value: string }>("SELECT key, value FROM labels WHERE message_id = ?", id)
      .toArray()
      .map((l) => [l.key, l.value]),
  );
  const changedSet: Record<string, string> = {};
  for (const [key, value] of Object.entries(set)) {
    if (current.get(key) === value) continue;
    sql.exec(
      "INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?) ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value",
      id,
      key,
      value,
    );
    changedSet[key] = value;
  }
  const removed: string[] = [];
  for (const key of current.keys()) {
    const stale = unset.includes(key) || replacePrefixes.some((p) => key.startsWith(p) && !(key in set));
    if (!stale) continue;
    sql.exec("DELETE FROM labels WHERE message_id = ? AND key = ?", id, key);
    removed.push(key);
  }
  if (Object.keys(changedSet).length || removed.length) {
    appendEvent(sql, {
      type: "labels.changed",
      actor,
      channel: row.channel,
      messageId: id,
      threadId: row.re ?? row.id,
      payload: {
        set: changedSet,
        unset: removed,
        previous: Object.fromEntries(
          [...Object.keys(changedSet), ...removed].filter((k) => current.has(k)).map((k) => [k, current.get(k)!]),
        ),
      },
    });
  }
}

type GitHubUser = { id: number; login: string };
type GitHubLabel = { name: string };
type Item = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user: GitHubUser;
  state: string;
  labels?: (GitHubLabel | string)[];
  assignees?: GitHubUser[];
  // pull requests
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  head?: { sha: string };
  pull_request?: { merged_at?: string | null };
};

/** The spec's root labels for an issue or a pull request. */
function itemLabels(repo: string, item: Item, isPull: boolean) {
  const set: Record<string, string> = {};
  const replace: string[] = [];
  if (isPull) {
    set.pr = `${repo}#${item.number}`;
    const merged = item.merged || Boolean(item.merged_at) || Boolean(item.pull_request?.merged_at);
    set.state = merged ? "merged" : item.state === "closed" ? "closed" : item.draft ? "draft" : "open";
    if (item.head?.sha) set.head = item.head.sha;
  } else {
    set.issue = `${repo}#${item.number}`;
    set.state = item.state === "closed" ? "closed" : "open";
  }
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

// ---------------------------------------------------------------------------
// GitHub → board

/** A GitHub user as a profile of the "github" principal: github/<login>. */
function githubActor(sql: SqlReader, user: GitHubUser): Actor {
  const profile = user.login.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || `user-${user.id}`;
  const actor: Actor = { id: `github:${user.id}`, principal: "github", profile, handle: `github/${profile}`, displayName: user.login };
  const now = Date.now();
  sql.exec(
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
}

function rootText(item: Item, isPull: boolean): string {
  const kind = isPull ? "Pull request" : "Issue";
  return `**${item.title}**\n\n${(item.body ?? "").trim() || "_No description._"}\n\n[${kind} #${item.number}](${item.html_url})`.slice(0, 10_000);
}

/** Replace a synced message's text, as an edit by its GitHub author. Editing a task's root holds the task. */
function editSynced(sql: SqlReader, id: string, rawText: string, actor: Actor) {
  const row = getMessageRow(sql, id);
  const text = rawText.slice(0, 10_000);
  if (row.deleted_at !== null || row.text === text) return;
  sql.exec("UPDATE messages SET text = ?, revision = revision + 1, edited_at = ? WHERE id = ?", text, Date.now(), id);
  appendEvent(sql, {
    type: "message.edited",
    actor,
    channel: row.channel,
    messageId: id,
    threadId: row.re ?? row.id,
    payload: { revision: row.revision + 1 },
  });
  if (row.re === null) onRootEdited(sql, id, actor);
}

/** Tombstone a synced message, as a delete by its GitHub author. Deleting a task's root cancels the task. */
function deleteSynced(sql: SqlReader, id: string, actor: Actor) {
  const row = getMessageRow(sql, id);
  if (row.deleted_at !== null) return;
  sql.exec("UPDATE messages SET text = '', blocks = '[]', revision = revision + 1, deleted_at = ? WHERE id = ?", Date.now(), id);
  for (const table of ["labels", "reactions", "mentions"]) sql.exec(`DELETE FROM ${table} WHERE message_id = ?`, id);
  appendEvent(sql, {
    type: "message.deleted",
    actor,
    channel: row.channel,
    messageId: id,
    threadId: row.re ?? row.id,
    payload: { revision: row.revision + 1 },
  });
  if (row.re === null) onRootDeleted(sql, id, actor);
}

type Posted = { actor: Actor; id: string };

/**
 * Find or start the thread for an issue or pull request, and bring its root
 * labels up to date. Null when the repository doesn't route this kind.
 */
function threadFor(sql: SqlReader, repo: string, item: Item, isPull: boolean, posted: Posted[], by?: GitHubUser): string | null {
  const route = repoRow(sql, repo);
  if (!route) return null;
  const existing = sql
    .exec<{ message_id: string }>(
      "SELECT message_id FROM sync_copies WHERE provider = 'github' AND repo = ? AND number = CAST(? AS INTEGER) AND kind IN ('issue', 'pull')",
      repo,
      item.number,
    )
    .toArray()[0]?.message_id;
  const author = githubActor(sql, item.user);
  const labels = itemLabels(repo, item, isPull);
  if (existing) {
    applyLabels(sql, existing, labels.set, labels.replace, [], by ? githubActor(sql, by) : author);
    return existing;
  }
  const channel = isPull ? route.pulls_channel : route.issues_channel;
  if (!channel) return null;
  sql.exec("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, 'github', ?)", channel, Date.now());
  const written = insertMessage(sql, author, {
    channel,
    re: null,
    replyTo: null,
    text: rootText(item, isPull),
    labels: labels.set,
    resolveMentions: false,
  });
  recordCopy(sql, { messageId: written.id, repo, number: item.number, kind: isPull ? "pull" : "issue", externalId: item.number, url: item.html_url });
  appendEvent(sql, {
    type: "thread.synced",
    actor: BOARD_ACTOR,
    channel,
    messageId: written.id,
    threadId: written.id,
    payload: { provider: "github", repo, kind: isPull ? "pull" : "issue", number: item.number, url: item.html_url },
  });
  posted.push({ actor: author, id: written.id });
  return written.id;
}

/** Add a reply for a GitHub comment, review or review comment, once. */
function replyFor(
  sql: SqlReader,
  repo: string,
  number: number,
  root: string,
  kind: CopyKind,
  comment: { id: number; user: GitHubUser; html_url: string },
  text: string,
  posted: Posted[],
) {
  if (copyOf(sql, repo, kind, comment.id)) return;
  const actor = githubActor(sql, comment.user);
  const written = insertMessage(sql, actor, {
    channel: getMessageRow(sql, root).channel,
    re: root,
    replyTo: null,
    text: text.slice(0, 10_000),
    resolveMentions: false,
  });
  recordCopy(sql, { messageId: written.id, repo, number, kind, externalId: comment.id, url: comment.html_url });
  posted.push({ actor, id: written.id });
}

type Comment = { id: number; body: string | null; html_url: string; user: GitHubUser; path?: string; line?: number | null; state?: string };

export type Delivery = {
  action?: string;
  repository?: { full_name: string };
  issue?: Item;
  pull_request?: Item;
  comment?: Comment;
  review?: Comment & { state: string };
  sender?: GitHubUser;
};

/** Our own reply coming back from GitHub: note its copy and skip it. */
function isOurs(sql: SqlReader, repo: string, number: number, kind: CopyKind, comment: Comment): boolean {
  const ours = MARKER.exec(comment.body ?? "")?.[1];
  if (!ours) return false;
  if (sql.exec("SELECT 1 FROM messages WHERE id = ?", ours).toArray().length) {
    recordCopy(sql, { messageId: ours, repo, number, kind, externalId: comment.id, url: comment.html_url });
  }
  return true;
}

const REVIEW_STATES: Record<string, string> = {
  approved: "Approved",
  changes_requested: "Requested changes",
  commented: "Reviewed",
  dismissed: "Dismissed a review",
};

/** Apply one verified delivery inside a transaction. Returns new messages to announce. */
export function applyDelivery(sql: SqlReader, event: string, payload: Delivery): Posted[] {
  const repo = payload.repository?.full_name.toLowerCase();
  if (!repo || !repoRow(sql, repo)) return [];
  const posted: Posted[] = [];
  const action = payload.action ?? "";

  if (event === "issues" && payload.issue) {
    // Pull requests arrive as `pull_request` events too; skip their issue twin.
    if (payload.issue.pull_request) return [];
    if (action === "deleted") {
      // A deleted issue leaves a tombstone; never start a thread for one.
      const root = copyOf(sql, repo, "issue", payload.issue.number);
      if (root) deleteSynced(sql, root, githubActor(sql, payload.sender ?? payload.issue.user));
      return posted;
    }
    const root = threadFor(sql, repo, payload.issue, false, posted, payload.sender);
    if (root && action === "edited") editSynced(sql, root, rootText(payload.issue, false), githubActor(sql, payload.issue.user));
    return posted;
  }

  if (event === "pull_request" && payload.pull_request) {
    const root = threadFor(sql, repo, payload.pull_request, true, posted, payload.sender);
    if (root && action === "edited") editSynced(sql, root, rootText(payload.pull_request, true), githubActor(sql, payload.pull_request.user));
    return posted;
  }

  if (event === "issue_comment" && payload.issue && payload.comment) {
    const isPull = Boolean(payload.issue.pull_request);
    const root = threadFor(sql, repo, payload.issue, isPull, posted, payload.sender);
    if (!root) return posted;
    const c = payload.comment;
    if (isOurs(sql, repo, payload.issue.number, "comment", c)) return posted;
    const text = `${(c.body ?? "").trim() || "_Empty comment._"}\n\n[Comment on GitHub](${c.html_url})`;
    if (action === "created") replyFor(sql, repo, payload.issue.number, root, "comment", c, text, posted);
    const id = copyOf(sql, repo, "comment", c.id);
    if (id && action === "edited") editSynced(sql, id, text, githubActor(sql, c.user));
    if (id && action === "deleted") deleteSynced(sql, id, githubActor(sql, c.user));
    return posted;
  }

  if (event === "pull_request_review" && payload.pull_request && payload.review) {
    const root = threadFor(sql, repo, payload.pull_request, true, posted, payload.sender);
    if (!root) return posted;
    const r = payload.review;
    const state = r.state.toLowerCase();
    const reviewer = githubActor(sql, r.user);
    const body = (r.body ?? "").trim();
    const text = `**${REVIEW_STATES[state] ?? "Reviewed"}**${body ? `\n\n${body}` : ""}\n\n[Review on GitHub](${r.html_url})`;
    if (action === "submitted") {
      if (state === "approved" || state === "changes_requested") applyLabels(sql, root, { review: state }, [], [], reviewer);
      // A bare "commented" review only wraps inline comments, which arrive on their own.
      if (state !== "commented" || body) replyFor(sql, repo, payload.pull_request.number, root, "review", r, text, posted);
    }
    if (action === "edited") {
      const id = copyOf(sql, repo, "review", r.id);
      if (id) editSynced(sql, id, text, reviewer);
    }
    if (action === "dismissed") applyLabels(sql, root, {}, [], ["review"], payload.sender ? githubActor(sql, payload.sender) : reviewer);
    return posted;
  }

  if (event === "pull_request_review_comment" && payload.pull_request && payload.comment) {
    const root = threadFor(sql, repo, payload.pull_request, true, posted, payload.sender);
    if (!root) return posted;
    const c = payload.comment;
    if (isOurs(sql, repo, payload.pull_request.number, "review_comment", c)) return posted;
    const where = c.path ? `\`${c.path}${c.line ? `:${c.line}` : ""}\`\n\n` : "";
    const text = `${where}${(c.body ?? "").trim() || "_Empty comment._"}\n\n[Review comment on GitHub](${c.html_url})`;
    if (action === "created") replyFor(sql, repo, payload.pull_request.number, root, "review_comment", c, text, posted);
    const id = copyOf(sql, repo, "review_comment", c.id);
    if (id && action === "edited") editSynced(sql, id, text, githubActor(sql, c.user));
    if (id && action === "deleted") deleteSynced(sql, id, githubActor(sql, c.user));
    return posted;
  }
  return posted;
}

type AppHookContext = WebhookContext<typeof requirements, "app">;
const empty = object({});
const EVENTS = new Set(["issues", "issue_comment", "pull_request", "pull_request_review", "pull_request_review_comment"]);

/**
 * GitHub's deliveries. The operator adds one webhook per synced repository
 * (or one for the organization) with Executor's callback URL and secret.
 */
export const githubWebhook = {
  account: { app: "github" },
  config: empty,
  state: empty,
  setup: {
    instructions: `
      In each repository you sync (or once for the whole organization), open
      **Settings → Webhooks → Add webhook** and enter:

      - **Payload URL:** the callback URL shown here.
      - **Content type:** \`application/json\`.
      - **Secret:** the signing secret shown here.
      - **Events:** choose **Let me select individual events**, then **Issues**, **Issue comments**,
        **Pull requests**, **Pull request reviews** and **Pull request review comments**.

      Then map the repository to a channel with the board's \`sync.link\` tool, such as
      \`sync.link({ repo: "acme/web", channel: "dev" })\`.
    `,
    signingSecret: "executor",
  },
  handle: async (ctx, { request, secret }) => {
    const body = await request.arrayBuffer();
    if (!(await verifySignature(secret, body, request.headers.get("x-hub-signature-256")))) {
      return new Response("bad signature", { status: 401 });
    }
    const event = request.headers.get("x-github-event") ?? "";
    if (!EVENTS.has(event)) return new Response(null, { status: 204 });
    const payload = JSON.parse(new TextDecoder().decode(body)) as Delivery;
    const posted = ctx.sql.transaction((sql) => applyDelivery(sql, event, payload));
    for (const p of posted) emitPosted(ctx as unknown as M, p.actor, hydrateOne(ctx.sql, p.id));
    return new Response(null, { status: 204 });
  },
} satisfies Webhook<AppHookContext, typeof empty, typeof empty>;

// ---------------------------------------------------------------------------
// Board → GitHub: only replies written on the board, only when the
// repository's link sends replies, never for `noSync` messages or threads.
// Deliveries retry up to five times, then record `message.sync_failed`.

type DeliveryContext = { sql: MutationContext<typeof requirements>["sql"]; fetch: typeof globalThis.fetch; app: { accounts: unknown } };

/** Queue a new reply for GitHub when its thread sends replies there. Runs in the posting transaction. */
export function queueOutbound(sql: SqlReader, messageId: string): boolean {
  const row = getMessageRow(sql, messageId);
  if (row.re === null || row.no_sync || row.author.startsWith("github:")) return false;
  const root = getMessageRow(sql, row.re);
  if (root.no_sync) return false;
  const thread = sql
    .exec<{ repo: string }>(
      "SELECT repo FROM sync_copies WHERE message_id = ? AND provider = 'github' AND kind IN ('issue', 'pull')",
      root.id,
    )
    .toArray()[0];
  if (!thread || !repoRow(sql, thread.repo)?.send_replies) return false;
  const now = Date.now();
  sql.exec(
    "INSERT OR IGNORE INTO sync_outbox (message_id, provider, status, attempts, next_at, created_at) VALUES (?, 'github', 'pending', 0, ?, ?)",
    messageId,
    now,
    now,
  );
  return true;
}

/** A board message as a GitHub comment. Mentions of GitHub users become their GitHub mentions. */
function outboundBody(sql: SqlReader, messageId: string): string {
  const row = getMessageRow(sql, messageId);
  const author = sql.exec<{ handle: string }>("SELECT handle FROM actors WHERE id = ?", row.author).toArray()[0]?.handle ?? row.author;
  const text = hydrateOne(sql, messageId).text.replace(/(^|[^\w@/])@github\/([a-z0-9][a-z0-9-]*)/gi, "$1@$2");
  return `**@${author}** on Board:\n\n${text}\n<!-- board:${messageId} -->`;
}

/**
 * Change a board message's own copy on GitHub after an edit or delete, best
 * effort: a failure is logged and the copy stays as it was.
 */
export async function syncChange(ctx: DeliveryContext, messageId: string, change: "edit" | "delete"): Promise<void> {
  const copy = ctx.sql
    .exec<{ repo: string; external_id: number }>(
      `SELECT c.repo, c.external_id FROM sync_copies c JOIN messages m ON m.id = c.message_id
       WHERE c.message_id = ? AND c.provider = 'github' AND c.kind = 'comment' AND m.author NOT LIKE 'github:%'`,
      messageId,
    )
    .toArray()[0];
  if (!copy || !repoRow(ctx.sql, copy.repo)?.send_replies) return;
  const gh = githubAccount(ctx);
  if (!gh) return;
  const path = `/repos/${copy.repo}/issues/comments/${copy.external_id}`;
  try {
    if (change === "delete") await githubApi(ctx.fetch, gh, "DELETE", path);
    else await githubApi(ctx.fetch, gh, "PATCH", path, { body: outboundBody(ctx.sql, messageId) });
  } catch (error) {
    console.warn(`board: couldn't ${change} the GitHub copy of ${messageId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Send one queued reply, if it's due and no other call is sending it. */
export async function deliverOutbound(ctx: DeliveryContext, messageId: string): Promise<void> {
  const now = Date.now();
  // Claim it: a crashed send's claim lapses after two minutes.
  const claimed =
    ctx.sql.exec(
      `UPDATE sync_outbox SET status = 'sending', attempts = attempts + 1, next_at = ?
       WHERE message_id = ? AND status IN ('pending', 'sending') AND next_at <= ?`,
      now + 120_000,
      messageId,
      now,
    ).rowsWritten > 0;
  if (!claimed) return;
  const row = getMessageRow(ctx.sql, messageId);
  const thread = ctx.sql
    .exec<{ repo: string; number: number }>(
      "SELECT repo, number FROM sync_copies WHERE message_id = ? AND provider = 'github' AND kind IN ('issue', 'pull')",
      row.re ?? "",
    )
    .toArray()[0];
  // Already on GitHub (a send that crashed before recording it), or no longer
  // wanted there: deleted, unlinked, or replies no longer sent.
  const copied =
    ctx.sql.exec("SELECT 1 FROM sync_copies WHERE message_id = ? AND provider = 'github' AND kind = 'comment'", messageId).toArray()
      .length > 0;
  if (copied || row.deleted_at !== null || !thread || !repoRow(ctx.sql, thread.repo)?.send_replies) {
    ctx.sql.exec("UPDATE sync_outbox SET status = ?, last_error = NULL WHERE message_id = ?", copied ? "done" : "dropped", messageId);
    return;
  }
  try {
    const gh = githubAccount(ctx);
    if (!gh) throw new Error("No GitHub account is linked to the board");
    const comment = await githubApi<{ id: number; html_url: string }>(
      ctx.fetch,
      gh,
      "POST",
      `/repos/${thread.repo}/issues/${thread.number}/comments`,
      { body: outboundBody(ctx.sql, messageId) },
    );
    ctx.sql.transaction((sql) => {
      recordCopy(sql, { messageId, repo: thread.repo, number: thread.number, kind: "comment", externalId: comment.id, url: comment.html_url });
      sql.exec("UPDATE sync_outbox SET status = 'done', last_error = NULL WHERE message_id = ?", messageId);
      // A delivery that succeeds clears earlier failures on GitHub from view.
      sql.exec("UPDATE sync_outbox SET last_error = NULL WHERE provider = 'github' AND status = 'failed'");
      appendEvent(sql, {
        type: "message.synced",
        actor: BOARD_ACTOR,
        channel: row.channel,
        messageId,
        threadId: row.re ?? row.id,
        payload: { provider: "github", repo: thread.repo, url: comment.html_url },
        // A delivery receipt is bookkeeping, not activity in the thread.
        bump: false,
      });
    });
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    ctx.sql.transaction((sql) => {
      // The row is gone if the repository was unlinked meanwhile.
      const left = sql.exec<{ attempts: number }>("SELECT attempts FROM sync_outbox WHERE message_id = ?", messageId).toArray()[0];
      if (!left) return;
      const { attempts } = left;
      if (attempts >= MAX_ATTEMPTS) {
        sql.exec("UPDATE sync_outbox SET status = 'failed', last_error = ? WHERE message_id = ?", reason, messageId);
        appendEvent(sql, {
          type: "message.sync_failed",
          actor: BOARD_ACTOR,
          channel: row.channel,
          messageId,
          threadId: row.re ?? row.id,
          payload: { provider: "github", repo: thread.repo, error: reason },
        });
      } else {
        // 30s, 1m, 2m, 4m between attempts.
        sql.exec(
          "UPDATE sync_outbox SET status = 'pending', last_error = ?, next_at = ? WHERE message_id = ?",
          reason,
          Date.now() + 30_000 * 2 ** (attempts - 1),
          messageId,
        );
      }
    });
  }
}

/** Send what's due. The board runs this every minute. */
export const retry = mutation(
  {
    description: "Send board replies waiting to go to GitHub now. The board also does this every minute.",
    input: object({}),
    output: object({ due: array(string()) }),
  },
  async (ctx: MutationContext<typeof requirements, "app">) => {
    const due = ctx.sql
      .exec<{ message_id: string }>(
        "SELECT message_id FROM sync_outbox WHERE status IN ('pending', 'sending') AND next_at <= ? ORDER BY next_at LIMIT 20",
        Date.now(),
      )
      .toArray()
      .map((r) => r.message_id);
    for (const id of due) await deliverOutbound(ctx as unknown as DeliveryContext, id);
    return { due };
  },
);

// ---------------------------------------------------------------------------
// Finding copies

/** The board thread a GitHub link points at, or undefined if it isn't synced. */
export function messageForLink(sql: SqlReader, raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BoardError("invalid_link", `Not a link: "${raw}".`);
  }
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
    throw new BoardError("invalid_link", `Only github.com links name synced threads: "${raw}".`);
  }
  const match = /^\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)/.exec(url.pathname);
  if (!match) return undefined;
  const repo = match[1]!.toLowerCase();
  const number = Number(match[3]);
  const hash = url.hash;
  const anchors: [RegExp, CopyKind][] = [
    [/^#issuecomment-(\d+)$/, "comment"],
    [/^#discussion_r(\d+)$/, "review_comment"],
    [/^#pullrequestreview-(\d+)$/, "review"],
  ];
  for (const [pattern, kind] of anchors) {
    const id = pattern.exec(hash)?.[1];
    if (id) return copyOf(sql, repo, kind, Number(id));
  }
  return sql
    .exec<{ message_id: string }>(
      "SELECT message_id FROM sync_copies WHERE provider = 'github' AND repo = ? AND number = CAST(? AS INTEGER) AND kind IN ('issue', 'pull')",
      repo,
      number,
    )
    .toArray()[0]?.message_id;
}

// ---------------------------------------------------------------------------
// Tools

function repoChannels(row: RepoRow): string[] {
  return [...new Set([row.pulls_channel, row.issues_channel].filter((c): c is string => Boolean(c)))];
}

/** Links whose channels the caller can all read. */
function status(sql: SqlReader, linked: boolean, access: Access, channel?: string) {
  return {
    githubLinked: linked,
    links: sql
      .exec<RepoRow>("SELECT * FROM sync_repos ORDER BY repo")
      .toArray()
      .filter((r) => repoChannels(r).every((c) => can(access, c, "read")))
      .filter((r) => !channel || r.pulls_channel === channel || r.issues_channel === channel)
      .map((r) => ({
        provider: r.provider,
        repo: r.repo,
        ...(r.pulls_channel ? { pulls: r.pulls_channel } : {}),
        ...(r.issues_channel ? { issues: r.issues_channel } : {}),
        sendReplies: r.send_replies === 1,
        createdAt: new Date(r.created_at).toISOString(),
      })),
  };
}

/** "acme/web", from "acme/web", "Acme/Web", "https://github.com/acme/web.git" and the like. */
function normalizeRepo(raw: string): string {
  const repo = raw.trim().toLowerCase().replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "");
  if (!REPO.test(repo)) throw new BoardError("invalid_repo", `Name a repository as owner/name: "${raw}".`);
  return repo;
}

/** Drop the repository's replies still waiting to go to GitHub. */
function dropQueued(sql: SqlReader, repo: string) {
  sql.exec(
    `DELETE FROM sync_outbox WHERE status IN ('pending', 'sending') AND message_id IN (
       SELECT m.id FROM messages m JOIN sync_copies c ON c.message_id = m.re
       WHERE c.provider = 'github' AND c.repo = ? AND c.kind IN ('issue', 'pull'))`,
    repo,
  );
}

export const list = query(
  {
    description:
      "Show which repositories sync with which channels, whether replies go back to GitHub, and whether the board has a GitHub account.",
    input: object({ channel: string({ description: "Only repositories that sync with this channel" }).optional() }),
    output: SyncStatus,
  },
  async (ctx: Q, input) =>
    status(ctx.sql, githubAccount(ctx) !== undefined, loadAccess(ctx.sql, describeActor(account(ctx))), input.channel),
);

export const link = mutation(
  {
    description:
      "Sync a GitHub repository into the board: each pull request and issue becomes a thread, with comments, reviews and inline review comments as replies, and GitHub's state as labels on the root (`pr`/`issue`, `state`, `review`, `head`, `tag.<label>`, `assignee.<login>`). Give `channel` for both, or `pulls` and `issues` to split them. Nothing goes back to GitHub unless `sendReplies` is true, and then only replies written on the board; a board thread never opens an issue. Needs `sync` in each channel, and to relink a repository, `sync` where it syncs now too. Turning `sendReplies` off drops replies still waiting to go. Channel access doesn't extend to GitHub: anyone who can see the repository sees replies sent there.",
    input: object({
      repo: string({ description: "`owner/name`, such as `acme/web`" }),
      channel: string({ description: "Channel for both pull requests and issues" }).optional(),
      pulls: string({ description: "Channel for pull requests, instead of `channel`" }).optional(),
      issues: string({ description: "Channel for issues, instead of `channel`" }).optional(),
      sendReplies: boolean({ description: "Post replies written on the board to GitHub as comments. Default false." }).optional(),
      as: As,
    }),
    output: SyncStatus,
  },
  async (ctx: M, input) => {
    const repo = normalizeRepo(input.repo);
    if (input.channel && (input.pulls || input.issues)) {
      throw new BoardError("invalid_input", "Give `channel`, or `pulls` and `issues`, not both.");
    }
    const pulls = input.channel ?? input.pulls;
    const issues = input.channel ?? input.issues;
    if (!pulls && !issues) throw new BoardError("invalid_input", "Give `channel`, or `pulls` and/or `issues`.");
    const channels = [...new Set([pulls, issues].filter((c): c is string => Boolean(c)).map(validateChannel))];
    const actor = describeActor(account(ctx), input.as);
    // Relinking a repository moves it: that needs `sync` where it syncs now, too.
    const requireSync = (sql: SqlReader) => {
      const existing = repoRow(sql, repo);
      for (const c of new Set([...channels, ...(existing ? repoChannels(existing) : [])])) requireAccess(sql, actor, c, "sync");
    };
    requireSync(ctx.sql);
    const gh = githubAccount(ctx);
    if (!gh) {
      throw new BoardError("github_not_linked", "Link a GitHub account to the board for everyone first (the app's `github` account requirement).");
    }
    // The token must see the repository.
    await githubApi(ctx.fetch, gh, "GET", `/repos/${repo}`);
    ctx.sql.transaction((sql) => {
      const me = ensureActor(sql, account(ctx), input.as);
      // Grants or the link may have changed while GitHub answered.
      requireSync(sql);
      const now = Date.now();
      if (!input.sendReplies) dropQueued(sql, repo);
      sql.exec(
        `INSERT INTO sync_repos (provider, repo, pulls_channel, issues_channel, send_replies, created_by, created_at)
         VALUES ('github', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (provider, repo) DO UPDATE SET pulls_channel = excluded.pulls_channel,
           issues_channel = excluded.issues_channel, send_replies = excluded.send_replies`,
        repo,
        pulls ? validateChannel(pulls) : null,
        issues ? validateChannel(issues) : null,
        input.sendReplies ? 1 : 0,
        me.principal,
        now,
      );
      for (const c of channels) {
        sql.exec("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", c, me.id, now);
        appendEvent(sql, { type: "sync.linked", actor: me, channel: c, payload: { provider: "github", repo, sendReplies: Boolean(input.sendReplies) } });
      }
    });
    return status(ctx.sql, true, loadAccess(ctx.sql, actor));
  },
);

export const unlink = mutation(
  {
    description: "Stop syncing a repository. Threads already synced stay on the board, and queued replies are dropped.",
    input: object({ repo: string(), as: As }),
    output: SyncStatus,
  },
  async (ctx: M, input) => {
    const repo = normalizeRepo(input.repo);
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      const row = repoRow(sql, repo);
      if (!row) return;
      for (const c of new Set([row.pulls_channel, row.issues_channel].filter((c): c is string => Boolean(c)))) {
        requireAccess(sql, actor, c, "sync");
      }
      sql.exec("DELETE FROM sync_repos WHERE provider = 'github' AND repo = ?", repo);
      dropQueued(sql, repo);
      for (const c of new Set([row.pulls_channel, row.issues_channel].filter((c): c is string => Boolean(c)))) {
        appendEvent(sql, { type: "sync.unlinked", actor, channel: c, payload: { provider: "github", repo } });
      }
    });
    return status(ctx.sql, githubAccount(ctx) !== undefined, loadAccess(ctx.sql, describeActor(account(ctx), input.as)));
  },
);

export const where = query(
  {
    description:
      "Show where a message's thread is synced: each GitHub pull request or issue it's a copy of, and the link to this message's own copy there.",
    input: object({ id: string({ description: "Any message id in the thread" }), as: As }),
    output: SyncCopies,
  },
  async (ctx: Q, input) => {
    const sql = ctx.sql;
    const row = getMessageRow(sql, input.id);
    requireAccess(sql, describeActor(account(ctx), input.as), row.channel, "read");
    const root = row.re ?? row.id;
    const threads = sql
      .exec<{ repo: string; number: number; kind: string; url: string | null }>(
        "SELECT repo, number, kind, url FROM sync_copies WHERE message_id = ? AND kind IN ('issue', 'pull')",
        root,
      )
      .toArray();
    const own = sql
      .exec<{ repo: string; kind: string; url: string | null }>("SELECT repo, kind, url FROM sync_copies WHERE message_id = ?", row.id)
      .toArray()[0];
    const outbox = sql
      .exec<{ status: string; last_error: string | null }>("SELECT status, last_error FROM sync_outbox WHERE message_id = ?", row.id)
      .toArray()[0];
    return {
      threads: threads.map((t) => ({
        provider: "github",
        repo: t.repo,
        kind: t.kind,
        number: t.number,
        ...(t.url ? { url: t.url } : {}),
      })),
      ...(own?.url ? { messageUrl: own.url } : {}),
      ...(outbox ? { delivery: outbox.status, ...(outbox.last_error ? { error: outbox.last_error } : {}) } : {}),
    };
  },
);

export const syncTools = router(
  { list, link, unlink, where, retry },
  {
    title: "Sync",
    description: "Bring GitHub pull requests and issues into channels as threads; optionally send board replies back.",
  },
);
