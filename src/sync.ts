import { array, boolean, mutation, number, object, query, router, string, type SqlReader, type WebhookContext, type Webhook } from "apps";
import { loadAccess, requireAccess } from "./access.js";
import { appendEvent, getMessageRow, hydrateOne, validateChannel, type Message } from "./board.js";
import { account, As, type M, type Q } from "./common.js";
import { BoardError } from "./errors.js";
import { githubApi, verifySignature, type GitHubAccount } from "./github.js";
import { describeActor, ensureActor, type Actor } from "./identity.js";
import { emitPosted, insertMessage } from "./messages.js";
import type { requirements } from "./requirements.js";

const REPO = /^[a-z0-9-]+\/[a-z0-9._-]+$/;
const MARKER = /<!-- board:(msg_[0-9a-f-]+) -->/;

type Link = { channel: string; provider: string; repo: string; created_by: string; created_at: number };

function linkFor(sql: SqlReader, channel: string): Link | undefined {
  return sql.exec<Link>("SELECT * FROM sync_links WHERE channel = ?", channel).toArray()[0];
}

function syncedIssue(sql: SqlReader, messageId: string) {
  return sql
    .exec<{ repo: string; issue: number }>("SELECT repo, issue FROM sync_items WHERE message_id = ? AND comment = 0", messageId)
    .toArray()[0];
}

function githubAccount(ctx: { app: { accounts: unknown } }): GitHubAccount | undefined {
  const accounts = (ctx.app.accounts as { github?: readonly GitHubAccount[] }).github ?? [];
  return accounts[0];
}

// ---------------------------------------------------------------------------
// Board → GitHub. Runs after the post's transaction; nothing rolls a GitHub
// write back, so the sync record is written once GitHub answers.

/** Push a new root or reply in a synced channel to GitHub. Returns a warning on failure. */
export async function pushToGitHub(ctx: M, actor: Actor, message: Message): Promise<string | null> {
  const link = linkFor(ctx.sql, message.channel);
  if (!link) return null;
  const gh = githubAccount(ctx);
  if (!gh) return "github_sync_skipped: No GitHub account is linked to the board, so this wasn't posted to GitHub.";
  const by = `@${actor.handle}`;
  const marker = `<!-- board:${message.id} -->`;
  try {
    if (message.re === undefined) {
      const firstLine = message.text.split("\n").find((l) => l.trim()) ?? "Board thread";
      const title = firstLine.replace(/^#+\s*/, "").slice(0, 120);
      const issue = await githubApi<{ number: number }>(ctx.fetch, gh, "POST", `/repos/${link.repo}/issues`, {
        title,
        body: `${message.text}\n\n— ${by} on Board\n${marker}`,
      });
      ctx.sql.transaction((sql) => {
        recordItem(sql, message.id, link.repo, issue.number, 0);
        setLabels(sql, message.id, { "github.issue": String(issue.number), "github.state": "open" });
      });
    } else {
      const root = syncedIssue(ctx.sql, message.re);
      if (!root) return null; // a thread from before the link
      const comment = await githubApi<{ id: number }>(ctx.fetch, gh, "POST", `/repos/${root.repo}/issues/${root.issue}/comments`, {
        body: `**${by}** on Board:\n\n${message.text}\n${marker}`,
      });
      ctx.sql.transaction((sql) => recordItem(sql, message.id, root.repo, root.issue, comment.id));
    }
    return null;
  } catch (error) {
    return `github_sync_failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
  }
}

function recordItem(sql: SqlReader, messageId: string, repo: string, issue: number, comment: number) {
  sql.exec(
    "INSERT OR IGNORE INTO sync_items (message_id, provider, repo, issue, comment, created_at) VALUES (?, 'github', ?, CAST(? AS INTEGER), CAST(? AS INTEGER), ?)",
    messageId,
    repo,
    issue,
    comment,
    Date.now(),
  );
}

/** Set board-owned labels without the caller's label checks. */
function setLabels(sql: SqlReader, messageId: string, labels: Record<string, string>, actor?: Actor) {
  const row = getMessageRow(sql, messageId);
  const set: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    const changed = sql.exec(
      "INSERT INTO labels (message_id, key, value) VALUES (?, ?, ?) ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value WHERE value != excluded.value",
      messageId,
      key,
      value,
    ).rowsWritten;
    if (changed > 0) set[key] = value;
  }
  if (actor && Object.keys(set).length) {
    appendEvent(sql, {
      type: "labels.changed",
      actor,
      channel: row.channel,
      messageId,
      threadId: row.re ?? row.id,
      payload: { set, unset: [] },
    });
  }
}

// ---------------------------------------------------------------------------
// GitHub → board

type GitHubUser = { id: number; login: string; type?: string };
type Issue = { number: number; title: string; body: string | null; html_url: string; user: GitHubUser; state: string; pull_request?: unknown };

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

/** Find or create the thread for an issue. Returns its root id, or null if the repo isn't linked. */
function threadForIssue(sql: SqlReader, repo: string, issue: Issue): { root: string; created: boolean; actor: Actor } | null {
  const link = sql.exec<Link>("SELECT * FROM sync_links WHERE provider = 'github' AND repo = ?", repo).toArray()[0];
  if (!link) return null;
  const known = sql
    .exec<{ message_id: string }>(
      "SELECT message_id FROM sync_items WHERE provider = 'github' AND repo = ? AND issue = CAST(? AS INTEGER) AND comment = 0",
      repo,
      issue.number,
    )
    .toArray()[0];
  const actor = githubActor(sql, issue.user);
  if (known) return { root: known.message_id, created: false, actor };
  // Our own issue, delivered before its sync record was written.
  const ours = MARKER.exec(issue.body ?? "")?.[1];
  if (ours && sql.exec("SELECT 1 FROM messages WHERE id = ?", ours).toArray().length) {
    recordItem(sql, ours, repo, issue.number, 0);
    return { root: ours, created: false, actor };
  }
  const kind = issue.pull_request ? "Pull request" : "Issue";
  const written = insertMessage(sql, actor, {
    channel: link.channel,
    re: null,
    replyTo: null,
    text: `**${issue.title}**\n\n${(issue.body ?? "").trim() || "_No description._"}\n\n[${kind} #${issue.number}](${issue.html_url})`.slice(0, 10_000),
    labels: { "github.issue": String(issue.number), "github.state": issue.state === "closed" ? "closed" : "open" },
  });
  recordItem(sql, written.id, repo, issue.number, 0);
  return { root: written.id, created: true, actor };
}

type Delivery = {
  action?: string;
  repository?: { full_name: string };
  issue?: Issue;
  comment?: { id: number; body: string | null; html_url: string; user: GitHubUser };
  sender?: GitHubUser;
};

/** Apply one verified delivery. Returns the messages to announce. */
export function applyDelivery(sql: SqlReader, event: string, payload: Delivery): { actor: Actor; id: string }[] {
  const repo = payload.repository?.full_name.toLowerCase();
  if (!repo || !payload.issue) return [];
  const posted: { actor: Actor; id: string }[] = [];
  {
    const thread = threadForIssue(sql, repo, payload.issue!);
    if (!thread) return [];
    if (thread.created) posted.push({ actor: thread.actor, id: thread.root });
    if (event === "issues" && (payload.action === "closed" || payload.action === "reopened")) {
      const by = payload.sender ? githubActor(sql, payload.sender) : thread.actor;
      setLabels(sql, thread.root, { "github.state": payload.action === "closed" ? "closed" : "open" }, by);
    }
    if (event === "issue_comment" && payload.action === "created" && payload.comment) {
      const comment = payload.comment;
      const ours = MARKER.exec(comment.body ?? "")?.[1];
      if (ours) {
        if (sql.exec("SELECT 1 FROM messages WHERE id = ?", ours).toArray().length) {
          recordItem(sql, ours, repo, payload.issue!.number, comment.id);
        }
        return posted;
      }
      const seen = sql
        .exec("SELECT 1 FROM sync_items WHERE provider = 'github' AND repo = ? AND comment = CAST(? AS INTEGER)", repo, comment.id)
        .toArray().length;
      if (seen) return posted;
      const actor = githubActor(sql, comment.user);
      const written = insertMessage(sql, actor, {
        channel: getMessageRow(sql, thread.root).channel,
        re: thread.root,
        replyTo: null,
        text: `${(comment.body ?? "").trim() || "_Empty comment._"}\n\n[Comment on GitHub](${comment.html_url})`.slice(0, 10_000),
      });
      recordItem(sql, written.id, repo, payload.issue!.number, comment.id);
      posted.push({ actor, id: written.id });
    }
    return posted;
  }
}

type AppHookContext = WebhookContext<typeof requirements, "app">;
const empty = object({});

/**
 * GitHub's issue and comment deliveries. The operator adds one webhook per
 * synced repository (or organization) with Executor's callback URL and secret.
 */
export const githubWebhook = {
  account: { app: "github" },
  config: empty,
  state: empty,
  setup: {
    instructions: `
      In each repository you link to a channel (or once for the whole organization), open
      **Settings → Webhooks → Add webhook** and enter:

      - **Payload URL:** the callback URL shown here.
      - **Content type:** \`application/json\`.
      - **Secret:** the signing secret shown here.
      - **Events:** choose **Let me select individual events**, then **Issues** and **Issue comments**.

      Then link a channel with the board's \`sync.link\` tool, such as \`sync.link({ channel: "dev", repo: "acme/web" })\`.
    `,
    signingSecret: "executor",
  },
  handle: async (ctx, { request, secret }) => {
    const body = await request.arrayBuffer();
    if (!(await verifySignature(secret, body, request.headers.get("x-hub-signature-256")))) {
      return new Response("bad signature", { status: 401 });
    }
    const event = request.headers.get("x-github-event") ?? "";
    if (event === "ping") return new Response(null, { status: 204 });
    if (event !== "issues" && event !== "issue_comment") return new Response(null, { status: 204 });
    const payload = JSON.parse(new TextDecoder().decode(body)) as Delivery;
    const posted = ctx.sql.transaction((sql) => applyDelivery(sql, event, payload));
    for (const p of posted) emitPosted(ctx as unknown as M, p.actor, hydrateOne(ctx.sql, p.id));
    return new Response(null, { status: 204 });
  },
} satisfies Webhook<AppHookContext, typeof empty, typeof empty>;

// ---------------------------------------------------------------------------
// Tools

const SyncLink = object({
  channel: string(),
  repo: string(),
  createdAt: string(),
});

const SyncStatus = object({
  githubLinked: boolean({ description: "Whether a GitHub account is linked to the board for everyone" }),
  links: array(SyncLink),
  threads: number({ description: "Board messages synced with GitHub" }),
});

function status(sql: SqlReader, linked: boolean) {
  return {
    githubLinked: linked,
    links: sql
      .exec<Link>("SELECT * FROM sync_links ORDER BY channel")
      .toArray()
      .map((l) => ({ channel: l.channel, repo: l.repo, createdAt: new Date(l.created_at).toISOString() })),
    threads: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sync_items").one().n,
  };
}

export const list = query(
  {
    description: "Show which channels sync with which GitHub repositories, and whether the board has a GitHub account.",
    input: object({}),
    output: SyncStatus,
  },
  async (ctx: Q) => status(ctx.sql, githubAccount(ctx) !== undefined),
);

export const link = mutation(
  {
    description:
      "Sync a channel with a GitHub repository: new issues and comments arrive as threads and replies, and threads started or answered in the channel are posted to GitHub. Needs `sync` permission on the channel and a GitHub account linked to the board. Channel access doesn't extend to GitHub: anyone who can see the repository sees the synced threads.",
    input: object({
      channel: string(),
      repo: string({ description: "`owner/name`, such as `acme/web`" }),
      as: As,
    }),
    output: SyncStatus,
  },
  async (ctx: M, input) => {
    const channel = validateChannel(input.channel);
    const repo = input.repo.trim().toLowerCase().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
    if (!REPO.test(repo)) throw new BoardError("invalid_repo", `Name a repository as owner/name: "${input.repo}".`);
    const actor = describeActor(account(ctx), input.as);
    requireAccess(ctx.sql, actor, channel, "sync");
    const gh = githubAccount(ctx);
    if (!gh) {
      throw new BoardError(
        "github_not_linked",
        "Link a GitHub account to the board for everyone first (the app's `github` account requirement).",
      );
    }
    // Check the token can see the repository before linking.
    await githubApi(ctx.fetch, gh, "GET", `/repos/${repo}`);
    ctx.sql.transaction((sql) => {
      const me = ensureActor(sql, account(ctx), input.as);
      const taken = sql.exec<Link>("SELECT * FROM sync_links WHERE provider = 'github' AND repo = ?", repo).toArray()[0];
      if (taken && taken.channel !== channel) {
        throw new BoardError("repo_linked", `${repo} already syncs with #${taken.channel}.`);
      }
      sql.exec(
        `INSERT INTO sync_links (channel, provider, repo, created_by, created_at) VALUES (?, 'github', ?, ?, ?)
         ON CONFLICT (channel) DO UPDATE SET repo = excluded.repo`,
        channel,
        repo,
        me.principal,
        Date.now(),
      );
      sql.exec("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", channel, me.id, Date.now());
      appendEvent(sql, { type: "sync.linked", actor: me, channel, payload: { provider: "github", repo } });
    });
    return status(ctx.sql, true);
  },
);

export const unlink = mutation(
  {
    description: "Stop syncing a channel with GitHub. Threads already synced stay on both sides.",
    input: object({ channel: string(), as: As }),
    output: SyncStatus,
  },
  async (ctx: M, input) => {
    const channel = validateChannel(input.channel);
    ctx.sql.transaction((sql) => {
      const actor = ensureActor(sql, account(ctx), input.as);
      requireAccess(sql, actor, channel, "sync", loadAccess(sql, actor));
      if (sql.exec("DELETE FROM sync_links WHERE channel = ?", channel).rowsWritten > 0) {
        appendEvent(sql, { type: "sync.unlinked", actor, channel, payload: { provider: "github" } });
      }
    });
    return status(ctx.sql, githubAccount(ctx) !== undefined);
  },
);

export const syncTools = router(
  { list, link, unlink },
  { title: "Sync", description: "Sync channels with GitHub repositories: issues as threads, comments as replies." },
);
