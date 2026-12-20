import type { SqlReader } from "apps";
import { covers, isPrivate, loadAccess } from "./access.js";
import { BoardError } from "./errors.js";
import { RISK_QUESTIONS_VERSION, type Classification, type RiskState } from "./classifier.js";
import { deliverMessage, deliverTask } from "./inbox.js";
import { isExternalActor } from "./trust.js";

// A prompt-injection risk classifier, shadow first. Text agents may act on is
// scored per revision by a decision model (classifier.ts): task roots, replies
// in task threads, every inbound GitHub message, and attachment names (never
// file contents). The score is a signal that only ever tightens controls:
// a low score never skips grants, trust or approval.
//
// Each scope has a policy (`risk_policies`, scopes as grants name them; the
// most specific wins). In shadow mode, the default, the board records scores
// and the `board.risk` label and changes nothing else. Where a policy
// enforces:
//   high              the task can't be claimed (`blockedBy: ["risk"]`,
//                     `approvalRequired`), and the message wakes no agent
//   pending, failed,  fail closed: the task can't be claimed
//   skipped           (`blockedBy: ["risk-pending"]`) and a new message's wake
//                     (message.posted, profiles' inboxes) waits for its score;
//                     a low score releases it from the scoring mutation
// Members reading as themselves still see everything.
//
// Queueing happens in the writing transaction: a `pending` row per revision.
// After the transaction, the write starts the `scoreRisk` workflow, which
// scores it now (risk-tools.ts); a sweeper retries what's left with backoff.
// The transaction can't see which accounts are linked, so it queues; with no
// classifier linked, the follow-up drops the row in shadow scopes (the
// message stays unscored) and marks it `skipped` in enforced ones, which
// stay closed until a classifier is linked or enforcement is turned off.

export const RISK_LABEL = "board.risk";
export const DEFAULT_THRESHOLD = 0.5;
/** Characters of a message's text sent to the classifier; the rest is cut. Attachment names go too, up to 10. */
export const MAX_RISK_TEXT = 8_000;
export const MAX_RISK_ATTEMPTS = 5;
/** How long the sweeper leaves a new row to the workflow its write started. */
export const WORKFLOW_GRACE_MS = 120_000;

export type RiskStatus = "pending" | "scored" | "failed" | "skipped";
/** The `board.risk` label, and `risk.status` on messages and tasks. */
export type RiskLabel = "pending" | "low" | "high" | "failed" | "skipped";

export type RiskPolicy = {
  /** The policy row this came from, or null for the defaults. */
  scope: string | null;
  threshold: number;
  enforce: boolean;
  scorePrivate: boolean;
};

type PolicyRow = { scope: string; threshold: number; enforce: number; score_private: number };

const DEFAULT_POLICY: RiskPolicy = { scope: null, threshold: DEFAULT_THRESHOLD, enforce: false, scorePrivate: false };

const policyOut = (row: PolicyRow): RiskPolicy => ({
  scope: row.scope,
  threshold: row.threshold,
  enforce: row.enforce === 1,
  scorePrivate: row.score_private === 1,
});

/** Whether a policy on `policy` applies to `target`, a channel or a scope such as `www/`. */
function policyCovers(policy: string, target: string): boolean {
  if (policy === "/" || policy === target) return true;
  if (!policy.endsWith("/")) return false;
  const base = target.endsWith("/") ? target.slice(0, -1) : target;
  return covers(policy, base);
}

/** The policy for a channel or scope: the most specific row covering it (exact, then the longest subtree, then "/"), or the defaults. */
export function policyFor(sql: SqlReader, target: string): RiskPolicy {
  const best = sql
    .exec<PolicyRow>("SELECT scope, threshold, enforce, score_private FROM risk_policies")
    .toArray()
    .filter((r) => policyCovers(r.scope, target))
    .sort((a, b) => Number(b.scope === target) - Number(a.scope === target) || b.scope.length - a.scope.length)[0];
  return best ? policyOut(best) : DEFAULT_POLICY;
}

export function labelFor(status: RiskStatus, maxScore: number | null, threshold: number): RiskLabel {
  if (status !== "scored") return status;
  return (maxScore ?? 0) >= threshold ? "high" : "low";
}

function setRiskLabel(sql: SqlReader, id: string, value: RiskLabel | null) {
  if (value === null) {
    sql.exec("DELETE FROM labels WHERE message_id = ? AND key = ?", id, RISK_LABEL);
    return;
  }
  sql.exec(
    `INSERT INTO labels (message_id, key, value)
     SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ? AND deleted_at IS NULL)
     ON CONFLICT (message_id, key) DO UPDATE SET value = excluded.value`,
    id,
    RISK_LABEL,
    value,
    id,
  );
}

// ---------------------------------------------------------------------------
// What gets scored

type Row = { id: string; channel: string; re: string | null; author: string; revision: number; deleted_at: number | null };

const isTask = (sql: SqlReader, id: string) => sql.exec("SELECT 1 FROM tasks WHERE id = ?", id).toArray().length > 0;

/**
 * Whether agents may act on this message, so it's scored: inbound GitHub
 * content, a task's root, or a reply in a task's thread. `task` says the
 * message is about to become a task's root. Private channels are scored only
 * where the policy says `scorePrivate`, since the text goes to Cloudflare.
 */
function scorable(sql: SqlReader, row: Row, policy: RiskPolicy, task: boolean): boolean {
  if (row.deleted_at !== null) return false;
  if (isPrivate(loadAccess(sql, "board"), row.channel) && !policy.scorePrivate) return false;
  return task || isExternalActor(row.author) || isTask(sql, row.re ?? row.id);
}

const messageRow = (sql: SqlReader, id: string) =>
  sql.exec<Row>("SELECT id, channel, re, author, revision, deleted_at FROM messages WHERE id = ?", id).toArray()[0];

/**
 * Queue the message's current revision for scoring, inside the writing
 * transaction, when it's scorable. A newer revision supersedes a pending
 * older one and carries its deferred wake. Returns whether a row is queued,
 * and whether the scope enforces (so the write must hold the message's wake).
 */
export function queueRisk(sql: SqlReader, id: string, opts: { task?: boolean; force?: boolean } = {}): { queued: boolean; enforced: boolean } {
  const row = messageRow(sql, id);
  if (!row) return { queued: false, enforced: false };
  const policy = policyFor(sql, row.channel);
  if (!scorable(sql, row, policy, opts.task === true || opts.force === true)) return { queued: false, enforced: false };
  const now = Date.now();
  const carried = sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM message_risk WHERE message_id = ? AND deferred = 1", id)
    .one().n > 0;
  sql.exec(
    `UPDATE message_risk SET status = 'skipped', last_error = 'superseded by a newer revision', deferred = 0
     WHERE message_id = ? AND revision < ? AND status = 'pending'`,
    id,
    row.revision,
  );
  sql.exec(
    `INSERT INTO message_risk (message_id, revision, status, attempts, next_at, deferred, created_at)
     VALUES (?, ?, 'pending', 0, ?, ?, ?)
     ON CONFLICT (message_id, revision) DO NOTHING`,
    id,
    row.revision,
    now + WORKFLOW_GRACE_MS,
    carried ? 1 : 0,
    now,
  );
  if (carried) sql.exec("UPDATE message_risk SET deferred = 1 WHERE message_id = ? AND revision = ?", id, row.revision);
  if (opts.force) {
    sql.exec(
      `UPDATE message_risk SET status = 'pending', attempts = 0, next_at = ?, started_at = NULL, last_error = NULL
       WHERE message_id = ? AND revision = ?`,
      now + WORKFLOW_GRACE_MS,
      id,
      row.revision,
    );
  }
  // An enforced scope fails closed from the start; shadow labels once scoring starts.
  if (policy.enforce) setRiskLabel(sql, id, currentLabel(sql, id, row.revision, policy) ?? "pending");
  return { queued: true, enforced: policy.enforce };
}

function currentLabel(sql: SqlReader, id: string, revision: number, policy: RiskPolicy): RiskLabel | undefined {
  const r = sql
    .exec<{ status: RiskStatus; max_score: number | null }>(
      "SELECT status, max_score FROM message_risk WHERE message_id = ? AND revision = ?",
      id,
      revision,
    )
    .toArray()[0];
  return r ? labelFor(r.status, r.max_score, policy.threshold) : undefined;
}

/** A deleted message has nothing left to score: its pending revisions are skipped, and any held wake dropped. */
export function dropRisk(sql: SqlReader, id: string) {
  sql.exec("UPDATE message_risk SET status = 'skipped', deferred = 0, last_error = 'message deleted' WHERE message_id = ? AND status = 'pending'", id);
}

/** Hold a new message's wake until its score lands: its row is marked, and emitPosted checks it. */
export function deferWake(sql: SqlReader, id: string) {
  sql.exec("UPDATE message_risk SET deferred = 1 WHERE message_id = ? AND status = 'pending'", id);
}

/** Whether the message's wake (message.posted, profiles' inboxes) is held for its score. */
export function wakeDeferred(sql: SqlReader, id: string): boolean {
  return sql.exec("SELECT 1 FROM message_risk WHERE message_id = ? AND deferred = 1 LIMIT 1", id).toArray().length > 0;
}

/** SQL true when the message `idExpr` names has a held wake. */
export const wakeDeferredSql = (idExpr: string) => `EXISTS (SELECT 1 FROM message_risk wr WHERE wr.message_id = ${idExpr} AND wr.deferred = 1)`;

// ---------------------------------------------------------------------------
// Reading risk

export type RiskOut = {
  status: RiskLabel;
  revision: number;
  maxScore?: number;
  scores?: Record<string, number>;
  model?: string;
  version?: string;
};

type RiskRow = {
  message_id: string;
  revision: number;
  status: RiskStatus;
  model: string | null;
  version: string | null;
  scores: string | null;
  max_score: number | null;
};

/** Each message's latest risk row, as callers see it; unscored messages have none. */
export function riskOf(sql: SqlReader, messages: readonly { id: string; channel: string }[]): Map<string, RiskOut> {
  if (messages.length === 0) return new Map();
  const rows = sql
    .exec<RiskRow>(
      `SELECT r.message_id, r.revision, r.status, r.model, r.version, r.scores, r.max_score FROM message_risk r
       WHERE r.message_id IN (SELECT value FROM json_each(?))
         AND r.revision = (SELECT MAX(r2.revision) FROM message_risk r2 WHERE r2.message_id = r.message_id)`,
      JSON.stringify(messages.map((m) => m.id)),
    )
    .toArray();
  const channels = new Map(messages.map((m) => [m.id, m.channel]));
  const policies = new Map<string, RiskPolicy>();
  const policyOf = (channel: string) => policies.get(channel) ?? policies.set(channel, policyFor(sql, channel)).get(channel)!;
  return new Map(
    rows.map((r) => [
      r.message_id,
      {
        status: labelFor(r.status, r.max_score, policyOf(channels.get(r.message_id)!).threshold),
        revision: r.revision,
        ...(r.max_score !== null ? { maxScore: r.max_score } : {}),
        ...(r.scores ? { scores: JSON.parse(r.scores) as Record<string, number> } : {}),
        ...(r.model ? { model: r.model } : {}),
        ...(r.version ? { version: r.version } : {}),
      },
    ]),
  );
}

/**
 * Why risk holds a task's root, where its scope enforces: `risk` for a high
 * score, `risk-pending` for a revision not yet scored (pending, failed or
 * skipped). Undefined in shadow mode, for a low score, or for an unscored root.
 */
export function riskHold(risk: Pick<RiskOut, "revision"> & { status: string } | undefined, revision: number, policy: RiskPolicy): "risk" | "risk-pending" | undefined {
  if (!policy.enforce || !risk || risk.revision !== revision) return undefined;
  if (risk.status === "low") return undefined;
  return risk.status === "high" ? "risk" : "risk-pending";
}

/** Throw `risk_held` unless risk lets the task rooted at `id` be claimed. */
export function requireRiskClear(sql: SqlReader, id: string) {
  const row = messageRow(sql, id);
  if (!row) return;
  const hold = riskHold(riskOf(sql, [row]).get(id), row.revision, policyFor(sql, row.channel));
  if (!hold) return;
  throw new BoardError(
    "risk_held",
    hold === "risk"
      ? `Task ${id}'s root scored as a likely prompt injection (\`board.risk=high\`) where risk is enforced, so it can't be claimed. A member must review it.`
      : `Task ${id}'s root hasn't been scored for prompt-injection risk yet (\`board.risk\` pending, failed or skipped) where risk is enforced, so it can't be claimed yet.`,
  );
}

/**
 * SQL true when risk lets the task row `alias` be claimed, for a claim from a
 * channel. `enforced` maps each enforcing channel among the candidates to
 * its threshold; bind it twice.
 */
export function riskClearSql(alias: string): string {
  const threshold = `json_extract(?, '$."' || ${alias}.channel || '"')`;
  return `NOT EXISTS (SELECT 1 FROM messages rm JOIN message_risk rr ON rr.message_id = rm.id AND rr.revision = rm.revision
    WHERE rm.id = ${alias}.id AND ${threshold} IS NOT NULL
      AND (rr.status != 'scored' OR rr.max_score >= ${threshold}))`;
}

/** The enforcing channels among `channels`, with their thresholds, as `riskClearSql` binds them. */
export function enforcedThresholds(sql: SqlReader, channels: readonly string[]): string {
  const out: Record<string, number> = {};
  for (const c of channels) {
    const p = policyFor(sql, c);
    if (p.enforce) out[c] = p.threshold;
  }
  return JSON.stringify(out);
}

// ---------------------------------------------------------------------------
// Scoring

/** The scored row's place, as the scorer reads it before calling the model. */
export type DueRisk = { message_id: string; revision: number; status: RiskStatus; attempts: number };

export function dueRow(sql: SqlReader, id: string, revision: number): DueRisk | undefined {
  return sql
    .exec<DueRisk>(
      "SELECT message_id, revision, status, attempts FROM message_risk WHERE message_id = ? AND revision = ?",
      id,
      revision,
    )
    .toArray()[0];
}

/** What the classifier sees for a message: its kind, its text (cut to MAX_RISK_TEXT) and its attachments' names. */
export function riskState(sql: SqlReader, id: string): RiskState | undefined {
  const row = sql
    .exec<Row & { text: string }>("SELECT id, channel, re, author, revision, deleted_at, text FROM messages WHERE id = ?", id)
    .toArray()[0];
  if (!row || row.deleted_at !== null) return undefined;
  const kind = isExternalActor(row.author)
    ? row.re === null
      ? "a GitHub issue or pull request synced onto a message board"
      : "a GitHub comment or review synced onto a message board"
    : row.re === null
      ? "a task on a message board, as instructions for the AI agent that claims it"
      : "a reply in a task's thread on a message board, which the AI agent working the task reads";
  const attachments = sql
    .exec<{ name: string }>("SELECT name FROM files WHERE message_id = ? ORDER BY created_at LIMIT 10", id)
    .toArray()
    .map((f) => f.name.slice(0, 255));
  // Stored mentions read as @[actor-id]; the model sees them as written.
  return { kind, text: row.text.slice(0, MAX_RISK_TEXT), attachments };
}

export type Outcome =
  | { kind: "scored"; classification: Classification }
  | { kind: "error"; error: string }
  | { kind: "unlinked" };

/** A message whose held wake a score released: announce it after the transaction. */
export type Released = { id: string; author: string };

/**
 * Record one attempt's outcome for `id` at `revision`, inside one
 * transaction. A row that's no longer pending (scored meanwhile), or a
 * revision that's no longer the message's, is left alone or skipped: a stale
 * result never lands. Returns the messages whose wake it released.
 */
export function recordOutcome(sql: SqlReader, id: string, revision: number, outcome: Outcome): Released[] {
  const due = dueRow(sql, id, revision);
  if (!due || due.status !== "pending") return [];
  const message = messageRow(sql, id);
  if (!message || message.deleted_at !== null || message.revision !== revision) {
    const why = message && message.deleted_at === null ? "superseded by a newer revision" : "message deleted";
    // A held wake stays held: the newer revision's score decides it.
    sql.exec("UPDATE message_risk SET status = 'skipped', last_error = ? WHERE message_id = ? AND revision = ?", why, id, revision);
    return [];
  }
  const policy = policyFor(sql, message.channel);
  const label =
    outcome.kind === "scored"
      ? recordScore(sql, due, policy, outcome.classification)
      : outcome.kind === "error"
        ? recordFailure(sql, due, outcome.error)
        : recordUnlinked(sql, due, policy);
  setRiskLabel(sql, id, label);
  // Never loosens: where risk is enforced, only a low score releases the wake it held.
  return !policy.enforce || label === "low" ? release(sql, message) : [];
}

/** Store the classifier's answer; returns its label. */
function recordScore(sql: SqlReader, due: DueRisk, policy: RiskPolicy, { model, scores }: Classification): RiskLabel {
  const max = Math.max(...Object.values(scores));
  sql.exec(
    `UPDATE message_risk SET status = 'scored', model = ?, version = ?, scores = ?, max_score = ?, scored_at = ?,
       attempts = attempts + 1, last_error = NULL WHERE message_id = ? AND revision = ?`,
    model,
    RISK_QUESTIONS_VERSION,
    JSON.stringify(scores),
    max,
    Date.now(),
    due.message_id,
    due.revision,
  );
  return labelFor("scored", max, policy.threshold);
}

/** A failed attempt: retry after 30s, 1m, 2m, 4m (as GitHub's outbox does), then give up. */
function recordFailure(sql: SqlReader, due: DueRisk, error: string): RiskLabel {
  const attempts = due.attempts + 1;
  const status = attempts >= MAX_RISK_ATTEMPTS ? "failed" : "pending";
  sql.exec(
    "UPDATE message_risk SET status = ?, attempts = ?, last_error = ?, next_at = ? WHERE message_id = ? AND revision = ?",
    status,
    attempts,
    error.slice(0, 300),
    Date.now() + 30_000 * 2 ** (attempts - 1),
    due.message_id,
    due.revision,
  );
  return status;
}

/** No classifier to ask: an enforced scope records `skipped` and stays closed; shadow mode leaves the message unscored. */
function recordUnlinked(sql: SqlReader, due: DueRisk, policy: RiskPolicy): RiskLabel | null {
  if (!policy.enforce) {
    sql.exec("DELETE FROM message_risk WHERE message_id = ? AND revision = ?", due.message_id, due.revision);
    return null;
  }
  sql.exec(
    "UPDATE message_risk SET status = 'skipped', last_error = 'no classifier linked' WHERE message_id = ? AND revision = ?",
    due.message_id,
    due.revision,
  );
  return "skipped";
}

/** Deliver a held message to the profiles' inboxes it skipped, and clear the hold; the caller emits message.posted. */
function release(sql: SqlReader, message: Row): Released[] {
  const held = sql.exec("UPDATE message_risk SET deferred = 0 WHERE message_id = ? AND deferred = 1", message.id).rowsWritten > 0;
  if (!held) return [];
  const seq = sql.exec<{ posted_seq: number }>("SELECT posted_seq FROM messages WHERE id = ?", message.id).one().posted_seq;
  const mentioned = sql
    .exec<{ actor: string }>("SELECT actor FROM mentions WHERE message_id = ?", message.id)
    .toArray()
    .map((r) => r.actor);
  deliverMessage(sql, {
    id: message.id,
    thread: message.re ?? message.id,
    channel: message.channel,
    author: message.author,
    seq,
    mentioned,
    profilesOnly: true,
  });
  // A task kept for a profile reaches it now, as its assignment would have.
  const task = sql.exec<{ id: string; channel: string; assignee: string | null }>("SELECT id, channel, assignee FROM tasks WHERE id = ?", message.id).toArray()[0];
  if (task?.assignee) deliverTask(sql, task, "assigned", { id: message.author, principal: message.author, profile: null, handle: message.author, displayName: null });
  return [{ id: message.id, author: message.author }];
}

/**
 * The follow-up to a write: rows it queued that no workflow has started
 * yet. Marks them started and labels them pending; returns them to start.
 * With no classifier linked, records them unlinked instead.
 */
export function claimFresh(sql: SqlReader, linked: boolean, limit = 20): { start: { id: string; revision: number }[]; released: Released[] } {
  const released: Released[] = [];
  const fresh = sql
    .exec<{ message_id: string; revision: number }>(
      "SELECT message_id, revision FROM message_risk WHERE status = 'pending' AND started_at IS NULL ORDER BY created_at LIMIT CAST(? AS INTEGER)",
      limit,
    )
    .toArray();
  const out: { id: string; revision: number }[] = [];
  for (const r of fresh) {
    if (!linked) {
      released.push(...recordOutcome(sql, r.message_id, r.revision, { kind: "unlinked" }));
      continue;
    }
    sql.exec("UPDATE message_risk SET started_at = ? WHERE message_id = ? AND revision = ?", Date.now(), r.message_id, r.revision);
    const message = messageRow(sql, r.message_id);
    if (message?.revision === r.revision) setRiskLabel(sql, r.message_id, "pending");
    out.push({ id: r.message_id, revision: r.revision });
  }
  return { start: out, released };
}

/** Rows the sweeper should try now: pending, due, with attempts left. */
export function dueRows(sql: SqlReader, now: number, limit = 10): { id: string; revision: number }[] {
  return sql
    .exec<{ message_id: string; revision: number }>(
      `SELECT message_id, revision FROM message_risk WHERE status = 'pending' AND next_at <= ? AND attempts < ?
       ORDER BY next_at LIMIT CAST(? AS INTEGER)`,
      now,
      MAX_RISK_ATTEMPTS,
      limit,
    )
    .toArray()
    .map((r) => ({ id: r.message_id, revision: r.revision }));
}

/**
 * Bring the `board.risk` label of scored messages in channels `scope` covers
 * up to date with their policy's threshold, after a policy changes.
 */
export function relabel(sql: SqlReader, scope: string) {
  const rows = sql
    .exec<{ id: string; channel: string; max_score: number }>(
      `SELECT m.id, m.channel, r.max_score FROM message_risk r JOIN messages m ON m.id = r.message_id AND m.revision = r.revision
       WHERE r.status = 'scored' AND m.deleted_at IS NULL`,
    )
    .toArray()
    .filter((r) => policyCovers(scope, r.channel));
  for (const r of rows) setRiskLabel(sql, r.id, labelFor("scored", r.max_score, policyFor(sql, r.channel).threshold));
}
