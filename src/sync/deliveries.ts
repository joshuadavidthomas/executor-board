/**
 * Applying one GitHub delivery to the board, in one transaction: issues,
 * pull requests, issue comments, reviews and inline review comments. Each
 * event's handler finds or starts the item's thread (inbound.ts), then
 * mirrors what changed. Our own replies coming back are recognized by their
 * marker and recorded as copies, never posted twice.
 */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import type { BoardError } from "../errors.ts";
import { copyOf, recordCopy, threadCopy, type Authored, type CopyKind, type GitHubUser } from "./copies.ts";
import { deleteSynced, editSynced, githubActor, replyFor, rootText, threadFor, type Applying } from "./inbound.ts";
import { applyLabels, type Item } from "./labels.ts";
import { MARKER } from "./outbound.ts";
import { repoRow } from "./repos.ts";

type Comment = Authored & { id: number; body: string | null; html_url: string; path?: string; line?: number | null; state?: string };

export type Delivery = {
  action?: string;
  repository?: { full_name: string };
  issue?: Item;
  pull_request?: Item;
  comment?: Comment;
  review?: Comment & { state: string };
  sender?: GitHubUser;
};

type Handler = (d: Applying, payload: Delivery) => Effect.Effect<void, BoardError>;

/** Our own reply coming back from GitHub: note its copy and skip it. */
const isOurs = (d: Applying, number: number, kind: CopyKind, comment: Comment) =>
  Effect.gen(function* () {
    const ours = MARKER.exec(comment.body ?? "")?.[1];
    if (!ours) return false;
    if (yield* d.db.first("SELECT 1 FROM messages WHERE id = ?", ours)) {
      yield* recordCopy(d.db, { messageId: ours, repo: d.repo, number, kind, externalId: comment.id, url: comment.html_url }, d.now);
    }
    return true;
  });

/** Find or start an item's thread; when the item itself was edited, edit its root to match. */
const syncRoot = (d: Applying, item: Item, isPull: boolean) =>
  Effect.gen(function* () {
    const root = yield* threadFor(d, item, isPull);
    if (root && d.action === "edited") yield* editSynced(d.db, root, rootText(item, isPull), yield* githubActor(d.db, item.user, d.now), d.now);
  });

/** Mirror a created, edited or deleted comment as a reply in the thread. */
const syncComment = (d: Applying, number: number, root: string, kind: CopyKind, c: Comment, text: string) =>
  Effect.gen(function* () {
    if (yield* isOurs(d, number, kind, c)) return;
    if (d.action === "created") yield* replyFor(d, number, root, kind, c, text);
    const id = yield* copyOf(d.db, d.repo, kind, c.id);
    if (!id) return;
    if (d.action === "edited") yield* editSynced(d.db, id, text, yield* githubActor(d.db, c.user, d.now), d.now);
    if (d.action === "deleted") yield* deleteSynced(d.db, id, yield* githubActor(d.db, c.user, d.now), d.now);
  });

const onIssues: Handler = (d, { issue, sender }) =>
  Effect.gen(function* () {
    // Pull requests arrive as `pull_request` events too; skip their issue twin.
    if (!issue || issue.pull_request) return;
    if (d.action !== "deleted") return yield* syncRoot(d, issue, false);
    // A deleted issue leaves a tombstone; never start a thread for one.
    const root = yield* threadCopy(d.db, d.repo, issue.number);
    if (root) yield* deleteSynced(d.db, root, yield* githubActor(d.db, sender ?? issue.user, d.now), d.now);
  });

const onPullRequest: Handler = (d, { pull_request }) => (pull_request ? syncRoot(d, pull_request, true) : Effect.void);

const onIssueComment: Handler = (d, { issue, comment: c }) =>
  Effect.gen(function* () {
    if (!issue || !c) return;
    const root = yield* threadFor(d, issue, Boolean(issue.pull_request));
    if (!root) return;
    const text = `${(c.body ?? "").trim() || "_Empty comment._"}\n\n[Comment on GitHub](${c.html_url})`;
    yield* syncComment(d, issue.number, root, "comment", c, text);
  });

const onReviewComment: Handler = (d, { pull_request: pr, comment: c }) =>
  Effect.gen(function* () {
    if (!pr || !c) return;
    const root = yield* threadFor(d, pr, true);
    if (!root) return;
    const where = c.path ? `\`${c.path}${c.line ? `:${c.line}` : ""}\`\n\n` : "";
    const text = `${where}${(c.body ?? "").trim() || "_Empty comment._"}\n\n[Review comment on GitHub](${c.html_url})`;
    yield* syncComment(d, pr.number, root, "review_comment", c, text);
  });

const REVIEW_STATES: Record<string, string> = {
  approved: "Approved",
  changes_requested: "Requested changes",
  commented: "Reviewed",
  dismissed: "Dismissed a review",
};

const onReview: Handler = (d, { pull_request: pr, review: r, sender }) =>
  Effect.gen(function* () {
    if (!pr || !r) return;
    const root = yield* threadFor(d, pr, true);
    if (!root) return;
    const state = r.state.toLowerCase();
    const reviewer = yield* githubActor(d.db, r.user, d.now);
    const body = (r.body ?? "").trim();
    const text = `**${REVIEW_STATES[state] ?? "Reviewed"}**${body ? `\n\n${body}` : ""}\n\n[Review on GitHub](${r.html_url})`;
    if (d.action === "submitted") {
      if (state === "approved" || state === "changes_requested") yield* applyLabels(d.db, root, { set: { review: state } }, reviewer, d.now);
      // A bare "commented" review only wraps inline comments, which arrive on their own.
      if (state !== "commented" || body) yield* replyFor(d, pr.number, root, "review", r, text);
    }
    if (d.action === "edited") {
      const id = yield* copyOf(d.db, d.repo, "review", r.id);
      if (id) yield* editSynced(d.db, id, text, reviewer, d.now);
    }
    if (d.action === "dismissed") {
      const by = sender ? yield* githubActor(d.db, sender, d.now) : reviewer;
      yield* applyLabels(d.db, root, { set: {}, unset: ["review"] }, by, d.now);
    }
  });

/** The GitHub events the board syncs, each with its handler. */
const HANDLERS = new Map<string, Handler>([
  ["issues", onIssues],
  ["issue_comment", onIssueComment],
  ["pull_request", onPullRequest],
  ["pull_request_review", onReview],
  ["pull_request_review_comment", onReviewComment],
]);

export const syncsEvent = (event: string) => HANDLERS.has(event);

/** Apply one verified delivery; the caller runs it in a transaction. A repository that isn't linked changes nothing. */
export const applyDelivery = (db: Db, event: string, payload: Delivery, now: number): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    const repo = payload.repository?.full_name.toLowerCase();
    const handler = HANDLERS.get(event);
    if (!repo || !handler || !(yield* repoRow(db, repo))) return;
    yield* handler({ db, repo, action: payload.action ?? "", sender: payload.sender, now }, payload);
  });
