/**
 * Recording what the classifier said about a queued revision. Each function
 * runs inside one transaction; the classifier itself is asked between them,
 * with no transaction open (scoring.ts).
 */
import { Effect } from "effect";
import type { Db } from "../db.ts";
import { isExternalActor } from "../hydrate.ts";
import { deliverMessage, deliverTask } from "../inbox/deliver.ts";
import { announcePosted } from "../posted.ts";
import { RISK_QUESTIONS_VERSION, type Classification, type RiskState } from "./classifier.ts";
import { labelFor, policyFor, setRiskLabel, type RiskLabel, type RiskPolicy, type RiskStatus } from "./policy.ts";
import { messageRow, type QueueRow } from "./queue.ts";

/** Characters of a message's text sent to the classifier; the rest is cut. Attachment names go too, up to 10. */
export const MAX_RISK_TEXT = 8_000;
export const MAX_RISK_ATTEMPTS = 5;

/** The scored row's place, as the scorer reads it before asking the model. */
export type DueRisk = { message_id: string; revision: number; status: RiskStatus; attempts: number };

export const dueRow = (db: Db, id: string, revision: number) =>
  db.first<DueRisk>("SELECT message_id, revision, status, attempts FROM message_risk WHERE message_id = ? AND revision = ?", id, revision);

const kindOf = (row: QueueRow) =>
  isExternalActor(row.author)
    ? row.re === null
      ? "a GitHub issue or pull request synced onto a message board"
      : "a GitHub comment or review synced onto a message board"
    : row.re === null
      ? "a task on a message board, as instructions for the AI agent that claims it"
      : "a reply in a task's thread on a message board, which the AI agent working the task reads";

/** What the classifier sees for a message: its kind, its text (cut to MAX_RISK_TEXT) and its attachments' names. */
export const riskState = (db: Db, id: string): Effect.Effect<RiskState | undefined> =>
  Effect.gen(function* () {
    const row = yield* db.first<QueueRow & { text: string }>(
      "SELECT id, channel, re, author, revision, deleted_at, text FROM messages WHERE id = ?",
      id,
    );
    if (!row || row.deleted_at !== null) return undefined;
    const files = yield* db.all<{ name: string }>("SELECT name FROM files WHERE message_id = ? ORDER BY created_at LIMIT 10", id);
    // Stored mentions read as @[actor-id]; the model sees them as written.
    return { kind: kindOf(row), text: row.text.slice(0, MAX_RISK_TEXT), attachments: files.map((f) => f.name.slice(0, 255)) };
  });

export type Outcome = { kind: "scored"; classification: Classification } | { kind: "error"; error: string } | { kind: "unlinked" };

/** A message whose held wake a score released, and announced (`message.posted`). */
export type Released = { id: string; author: string };

/** Store the classifier's answer; returns its label. */
const recordScore = (db: Db, due: DueRisk, policy: RiskPolicy, { model, scores }: Classification, now: number) =>
  Effect.gen(function* () {
    const max = Math.max(...Object.values(scores));
    yield* db.run(
      `UPDATE message_risk SET status = 'scored', model = ?, version = ?, scores = ?, max_score = ?, scored_at = ?,
         attempts = attempts + 1, last_error = NULL WHERE message_id = ? AND revision = ?`,
      model,
      RISK_QUESTIONS_VERSION,
      JSON.stringify(scores),
      max,
      now,
      due.message_id,
      due.revision,
    );
    return labelFor("scored", max, policy.threshold);
  });

/** How long after its `attempts`th failure a revision is tried again: 30s, 1m, 2m, 4m. */
export const retryDelayMs = (attempts: number) => 30_000 * 2 ** (attempts - 1);

/** A failed attempt: retry after `retryDelayMs`, until MAX_RISK_ATTEMPTS, then give up. */
const recordFailure = (db: Db, due: DueRisk, error: string, now: number) =>
  Effect.gen(function* () {
    const attempts = due.attempts + 1;
    const status: RiskLabel = attempts >= MAX_RISK_ATTEMPTS ? "failed" : "pending";
    yield* db.run(
      "UPDATE message_risk SET status = ?, attempts = ?, last_error = ?, next_at = ? WHERE message_id = ? AND revision = ?",
      status,
      attempts,
      error.slice(0, 300),
      now + retryDelayMs(attempts),
      due.message_id,
      due.revision,
    );
    return status;
  });

/** No classifier to ask: an enforced scope records `skipped` and stays closed; shadow mode leaves the message unscored. */
const recordUnlinked = (db: Db, due: DueRisk, policy: RiskPolicy) =>
  Effect.gen(function* () {
    if (!policy.enforce) {
      yield* db.run("DELETE FROM message_risk WHERE message_id = ? AND revision = ?", due.message_id, due.revision);
      return null;
    }
    yield* db.run(
      "UPDATE message_risk SET status = 'skipped', last_error = 'no classifier linked' WHERE message_id = ? AND revision = ?",
      due.message_id,
      due.revision,
    );
    return "skipped" as const;
  });

/** Deliver a held message to the profiles' inboxes it skipped, clear the hold, and announce it as its write would have. */
const release = (db: Db, message: QueueRow, now: number) =>
  Effect.gen(function* () {
    const held = yield* db.changed("UPDATE message_risk SET deferred = 0 WHERE message_id = ? AND deferred = 1", message.id);
    if (held === 0) return [];
    const { posted_seq } = yield* db.one<{ posted_seq: number }>("SELECT posted_seq FROM messages WHERE id = ?", message.id);
    const mentioned = (yield* db.all<{ actor: string }>("SELECT actor FROM mentions WHERE message_id = ?", message.id)).map((r) => r.actor);
    const thread = message.re ?? message.id;
    const delivery = { id: message.id, thread, channel: message.channel, author: message.author, seq: posted_seq, mentioned, profilesOnly: true };
    yield* deliverMessage(db, delivery, now);
    // A task kept for a profile reaches it now, as its assignment would have.
    const task = yield* db.first<{ id: string; channel: string; assignee: string | null }>(
      "SELECT id, channel, assignee FROM tasks WHERE id = ?",
      message.id,
    );
    if (task?.assignee) yield* deliverTask(db, task, "assigned", { id: message.author }, now);
    yield* announcePosted(db, message.id, now);
    return [{ id: message.id, author: message.author }];
  });

/** The label an outcome leaves on the message. */
const recordAny = (db: Db, due: DueRisk, policy: RiskPolicy, outcome: Outcome, now: number) =>
  outcome.kind === "scored"
    ? recordScore(db, due, policy, outcome.classification, now)
    : outcome.kind === "error"
      ? recordFailure(db, due, outcome.error, now)
      : recordUnlinked(db, due, policy);

/**
 * Record one attempt's outcome for `id` at `revision`. A row that's no longer
 * pending (scored meanwhile), or a revision that's no longer the message's,
 * is left alone or skipped: a stale result never lands. Returns the messages
 * whose wake it released.
 */
export const recordOutcome = (db: Db, id: string, revision: number, outcome: Outcome, now: number): Effect.Effect<Released[]> =>
  Effect.gen(function* () {
    const due = yield* dueRow(db, id, revision);
    if (!due || due.status !== "pending") return [];
    const message = yield* messageRow(db, id);
    if (!message || message.deleted_at !== null || message.revision !== revision) {
      const why = message && message.deleted_at === null ? "superseded by a newer revision" : "message deleted";
      // A held wake stays held: the newer revision's score decides it.
      yield* db.run("UPDATE message_risk SET status = 'skipped', last_error = ? WHERE message_id = ? AND revision = ?", why, id, revision);
      return [];
    }
    const policy = yield* policyFor(db, message.channel);
    const label = yield* recordAny(db, due, policy, outcome, now);
    yield* setRiskLabel(db, id, label);
    // Never loosens: where risk is enforced, only a low score releases the wake it held.
    return !policy.enforce || label === "low" ? yield* release(db, message, now) : [];
  });

/**
 * The follow-up to a write: rows it queued that no scoring has started yet.
 * Marks them started and labels them pending; returns them to start. With no
 * classifier linked, records them unlinked instead.
 */
export const claimFresh = (db: Db, linked: boolean, now: number, limit = 20) =>
  Effect.gen(function* () {
    const released: Released[] = [];
    const start: { id: string; revision: number; startedAt: number }[] = [];
    const fresh = yield* db.all<{ message_id: string; revision: number }>(
      "SELECT message_id, revision FROM message_risk WHERE status = 'pending' AND started_at IS NULL ORDER BY created_at LIMIT CAST(? AS INTEGER)",
      limit,
    );
    for (const r of fresh) {
      if (!linked) {
        released.push(...(yield* recordOutcome(db, r.message_id, r.revision, { kind: "unlinked" }, now)));
        continue;
      }
      yield* db.run("UPDATE message_risk SET started_at = ? WHERE message_id = ? AND revision = ?", now, r.message_id, r.revision);
      const message = yield* messageRow(db, r.message_id);
      if (message?.revision === r.revision) yield* setRiskLabel(db, r.message_id, "pending");
      start.push({ id: r.message_id, revision: r.revision, startedAt: now });
    }
    return { start, released };
  });

/** Rows the sweep (jobs.ts) should try: pending, due by `before`, with attempts left. */
export const dueRows = (db: Db, before: number, limit = 10) =>
  Effect.map(
    db.all<{ message_id: string; revision: number }>(
      `SELECT message_id, revision FROM message_risk WHERE status = 'pending' AND next_at <= ? AND attempts < ?
       ORDER BY next_at LIMIT CAST(? AS INTEGER)`,
      before,
      MAX_RISK_ATTEMPTS,
      limit,
    ),
    (rows) => rows.map((r) => ({ id: r.message_id, revision: r.revision })),
  );
