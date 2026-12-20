/**
 * `sync.list`, `sync.link` (page-only), `sync.unlink` (page-only) and
 * `sync.where`. Linking and unlinking change what reaches the board and what
 * leaves it, and the trust policy decides what agents may act on, so only a
 * person on the board's page does that; agents read status.
 */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { As, readAs, requirePage, transactAsPage } from "../acting.ts";
import { can, loadAccess, requireAccess, type Access } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure, type BoardError } from "../errors.ts";
import { getMessageRow } from "../hydrate.ts";
import type { Actor } from "../identity.ts";
import { appendEvent } from "../log.ts";
import * as S from "../shapes/sync.ts";
import { described } from "../shapes.ts";
import { githubApi, NOT_LINKED, type Via } from "../sync/github.ts";
import { dropQueued } from "../sync/outbound.ts";
import { normalizeRepo, repoChannels, repoRow, type RepoRow } from "../sync/repos.ts";
import { dropVouchList, vouchStatus } from "../sync/vouch.ts";
import { isLinked, type Syncer } from "../sync/workflow.ts";
import { TRUST_POLICIES, type TrustPolicy } from "../trust.ts";
import { validateChannel } from "../validate.ts";

const opt = Schema.optionalKey;

export const List = Tool.make("sync.list", {
  description:
    "Show which repositories sync with which channels, whether replies go back to GitHub, each one's trust policy, its webhook, and its Vouch list (where it was found, how many authors it vouches for and denounces, when it was read, and the last error), and whether the board has a GitHub account.",
  parameters: Schema.Struct({ channel: opt(described(Schema.String, "Only repositories that sync with this channel")) }),
  success: S.SyncStatus,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Link = Tool.make("sync.link", {
  description:
    "Sync a GitHub repository into the board, or change how it syncs: each pull request and issue becomes a thread, with comments, reviews and inline review comments as replies, and GitHub's state as labels on the root (`pr`/`issue`, `state`, `review`, `head`, `tag.<label>`, `assignee.<login>`). Give `channel` for both, or `pulls` and `issues` to split them. Nothing goes back to GitHub unless `sendReplies` is true, and then only replies written on the board; a board thread never opens an issue. Needs `sync` in each channel, and to relink a repository, `sync` where it syncs now too. The board registers the repository's webhook and rereads its Vouch list in the background; `sync.list` shows how that went. Turning `sendReplies` off drops replies still waiting to go. Channel access doesn't extend to GitHub: anyone who can see the repository sees replies sent there. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    repo: described(Schema.String, "`owner/name`, such as `acme/web`"),
    channel: opt(described(Schema.String, "Channel for both pull requests and issues")),
    pulls: opt(described(Schema.String, "Channel for pull requests, instead of `channel`")),
    issues: opt(described(Schema.String, "Channel for issues, instead of `channel`")),
    sendReplies: opt(described(Schema.Boolean, "Post replies written on the board to GitHub as comments. Default false.")),
    trustPolicy: opt(
      described(
        Schema.String,
        "Which inbound content agents may act on. `vouch` (default for a new link): authors who are the repository's owners, members or collaborators, bots, and authors vouched in its `VOUCHED.td` (Vouch's format) are trusted; everyone else is quarantined. `open`: everyone is trusted. `quarantine`: no one is. Under every policy, authors the list denounces are denounced. Quarantined content wakes no agent and can't become a task (see `tasks.promote`). Omit to keep the current policy.",
      ),
    ),
  }),
  success: S.SyncStatus,
  failure: BoardFailure,
});

export const Unlink = Tool.make("sync.unlink", {
  description:
    "Stop syncing a repository and remove its webhook at GitHub. Threads already synced stay on the board, and queued replies are dropped. Needs `sync` where it syncs. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({ repo: Schema.String }),
  success: S.SyncStatus,
  failure: BoardFailure,
});

export const Where = Tool.make("sync.where", {
  description:
    "Show where a message's thread is synced: each GitHub pull request or issue it's a copy of, the link to this message's own copy there, and, for a reply going to GitHub, how its delivery stands.",
  parameters: Schema.Struct({ id: described(Schema.String, "Any message id in the thread"), as: As }),
  success: S.SyncCopies,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

const linkOut = (db: Db, r: RepoRow) =>
  Effect.map(vouchStatus(db, r.repo), (vouch) => ({
    provider: r.provider,
    repo: r.repo,
    ...(r.pulls_channel ? { pulls: r.pulls_channel } : {}),
    ...(r.issues_channel ? { issues: r.issues_channel } : {}),
    sendReplies: r.send_replies === 1,
    trustPolicy: r.trust_policy,
    vouch,
    webhook: { registered: r.hook_id !== null, ...(r.hook_error && r.hook_id === null ? { error: r.hook_error } : {}) },
    createdAt: new Date(r.created_at).toISOString(),
  }));

/** Links whose channels the reader can all read. */
const status = (db: Db, linked: boolean, access: Access, channel?: string) =>
  Effect.gen(function* () {
    const rows = (yield* db.all<RepoRow>("SELECT * FROM sync_repos ORDER BY repo"))
      .filter((r) => repoChannels(r).every((c) => can(access, c, "read")))
      .filter((r) => !channel || r.pulls_channel === channel || r.issues_channel === channel);
    return { githubLinked: linked, links: yield* Effect.forEach(rows, (r) => linkOut(db, r)) };
  });

const statusFor = (db: Db, linked: boolean, actor: Actor, channel?: string) =>
  Effect.flatMap(loadAccess(db, actor), (access) => status(db, linked, access, channel));

export const list = (db: Db, sync: Syncer, input: Tool.Parameters<typeof List>) =>
  Effect.flatMap(sync.via, (via) => readAs(db, {}, (actor) => statusFor(db, isLinked(via), actor, input.channel)));

type Target = { repo: string; pulls: string | null; issues: string | null; channels: string[]; trustPolicy?: TrustPolicy };

const target = (input: Tool.Parameters<typeof Link>): Target => {
  const repo = normalizeRepo(input.repo);
  if (input.channel && (input.pulls || input.issues)) throw boardError("invalid_input", "Give `channel`, or `pulls` and `issues`, not both.");
  if (input.trustPolicy !== undefined && !(TRUST_POLICIES as readonly string[]).includes(input.trustPolicy)) {
    throw boardError("invalid_input", `\`trustPolicy\` is one of ${TRUST_POLICIES.join(", ")}: "${input.trustPolicy}".`);
  }
  const pulls = input.channel ?? input.pulls;
  const issues = input.channel ?? input.issues;
  if (!pulls && !issues) throw boardError("invalid_input", "Give `channel`, or `pulls` and/or `issues`.");
  const p = pulls ? validateChannel(pulls) : null;
  const i = issues ? validateChannel(issues) : null;
  return {
    repo,
    pulls: p,
    issues: i,
    channels: [...new Set([p, i].filter((c): c is string => c !== null))],
    ...(input.trustPolicy ? { trustPolicy: input.trustPolicy as TrustPolicy } : {}),
  };
};

/** `sync` in every channel the link names and, for a relink, where it syncs now. */
const requireSync = (db: Db, actor: Actor, repo: string, channels: string[]) =>
  Effect.gen(function* () {
    const existing = yield* repoRow(db, repo);
    const access = yield* loadAccess(db, actor);
    for (const c of new Set([...channels, ...(existing ? repoChannels(existing) : [])])) yield* requireAccess(db, actor, c, "sync", access);
  });

/** Fail unless the board's GitHub account can see the repository. */
const requireVisible = (via: Via, repo: string): Effect.Effect<void, BoardError> => {
  if (via === NOT_LINKED) {
    return Effect.fail(
      boardError("github_not_linked", "Link a GitHub account to the board for everyone first: the app's `github` account, on its page in Executor."),
    );
  }
  return githubApi(via, "GET", `/repos/${repo}`).pipe(
    Effect.asVoid,
    Effect.mapError((error) =>
      boardError(
        "github_error",
        error.status === 404
          ? `GitHub doesn't show ${repo} to the board's account. Check the name, and that the account's token can read the repository.`
          : `GitHub couldn't check ${repo}: ${error.message}`,
      ),
    ),
  );
};

const saveLink = (db: Db, t: Target, sendReplies: boolean, actor: Actor, now: number) =>
  Effect.gen(function* () {
    // Grants or the link may have changed while GitHub answered.
    yield* requireSync(db, actor, t.repo, t.channels);
    const before = yield* repoRow(db, t.repo);
    const trustPolicy = t.trustPolicy ?? before?.trust_policy ?? "vouch";
    if (!sendReplies) yield* dropQueued(db, t.repo);
    yield* db.run(
      `INSERT INTO sync_repos (provider, repo, pulls_channel, issues_channel, send_replies, trust_policy, created_by, created_at)
       VALUES ('github', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, repo) DO UPDATE SET pulls_channel = excluded.pulls_channel,
         issues_channel = excluded.issues_channel, send_replies = excluded.send_replies, trust_policy = excluded.trust_policy`,
      t.repo,
      t.pulls,
      t.issues,
      sendReplies ? 1 : 0,
      trustPolicy,
      actor.principal,
      now,
    );
    for (const c of t.channels) {
      yield* db.run("INSERT OR IGNORE INTO channels (path, created_by, created_at) VALUES (?, ?, ?)", c, actor.id, now);
      const payload = { provider: "github", repo: t.repo, sendReplies, trustPolicy };
      yield* appendEvent(db, { type: "sync.linked", actor, channel: c, payload }, now);
    }
    return yield* statusFor(db, true, actor);
  });

export const link = (db: Db, sync: Syncer, input: Tool.Parameters<typeof Link>) =>
  Effect.gen(function* () {
    yield* requirePage("link repositories to GitHub");
    const t = yield* pure(() => target(input));
    yield* transactAsPage(db, "link repositories to GitHub", (actor) => requireSync(db, actor, t.repo, t.channels));
    yield* requireVisible(yield* sync.via, t.repo);
    const saved = yield* transactAsPage(db, "link repositories to GitHub", (actor, now) =>
      Effect.map(saveLink(db, t, input.sendReplies === true, actor, now), (out) => ({ out, now })),
    );
    // The webhook, if it has none, and the Vouch list, in the background.
    yield* sync.syncRepo(t.repo, `link:${saved.now}`);
    return saved.out;
  });

export const unlink = (db: Db, sync: Syncer, input: Tool.Parameters<typeof Unlink>) =>
  Effect.gen(function* () {
    yield* requirePage("unlink repositories");
    const repo = yield* pure(() => normalizeRepo(input.repo));
    const linked = isLinked(yield* sync.via);
    const done = yield* transactAsPage(db, "unlink repositories", (actor, now) =>
      Effect.gen(function* () {
        const row = yield* repoRow(db, repo);
        if (row) {
          const access = yield* loadAccess(db, actor);
          for (const c of repoChannels(row)) yield* requireAccess(db, actor, c, "sync", access);
          yield* db.run("DELETE FROM sync_repos WHERE provider = 'github' AND repo = ?", repo);
          yield* dropQueued(db, repo);
          yield* dropVouchList(db, repo);
          for (const c of repoChannels(row)) yield* appendEvent(db, { type: "sync.unlinked", actor, channel: c, payload: { provider: "github", repo } }, now);
        }
        return { row, out: yield* statusFor(db, linked, actor) };
      }),
    );
    if (done.row?.hook_id != null && done.row.hook_account) yield* sync.dropHook(repo, done.row.hook_id, done.row.hook_account);
    return done.out;
  });

export const where = (db: Db, input: Tool.Parameters<typeof Where>) =>
  readAs(db, input, (actor) =>
    Effect.gen(function* () {
      const row = yield* getMessageRow(db, input.id);
      yield* requireAccess(db, actor, row.channel, "read");
      const threads = yield* db.all<{ repo: string; number: number; kind: string; url: string | null }>(
        "SELECT repo, number, kind, url FROM sync_copies WHERE message_id = ? AND kind IN ('issue', 'pull')",
        row.re ?? row.id,
      );
      const own = yield* db.first<{ url: string | null }>("SELECT url FROM sync_copies WHERE message_id = ?", row.id);
      const outbox = yield* db.first<{ status: string; last_error: string | null }>(
        "SELECT status, last_error FROM sync_outbox WHERE message_id = ?",
        row.id,
      );
      return {
        threads: threads.map((t) => ({ provider: "github", repo: t.repo, kind: t.kind, number: t.number, ...(t.url ? { url: t.url } : {}) })),
        ...(own?.url ? { messageUrl: own.url } : {}),
        ...(outbox ? { delivery: outbox.status, ...(outbox.last_error ? { error: outbox.last_error } : {}) } : {}),
      };
    }),
  );
