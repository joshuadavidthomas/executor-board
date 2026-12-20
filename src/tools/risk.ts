/**
 * `risk.status`, `risk.configure` (page-only) and `risk.rescore`. Scoring
 * itself runs in the background (risk/workflow.ts, and the sweep in jobs.ts).
 */
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";
import { ReadAsField, readAs, transactAs } from "../acting.ts";
import { requireAccess, validateScope } from "../access.ts";
import type { Db } from "../db.ts";
import { BoardFailure, boardError, pure } from "../errors.ts";
import { appendEvent } from "../log.ts";
import { getMessageRow, hydrateOne } from "../hydrate.ts";
import { DEFAULT_THRESHOLD, relabel } from "../risk/policy.ts";
import { queueRisk } from "../risk/queue.ts";
import { riskStatus } from "../risk/status.ts";
import * as S from "../shapes.ts";
import { described } from "../shapes.ts";
import { WriteAsFields } from "./task-fields.ts";
import { configureScope, ScopeField, scopeChannel } from "./scope.ts";

const opt = Schema.optionalKey;

const RiskStatus = Schema.Struct({
  scope: Schema.String,
  threshold: described(Schema.Finite, "A revision whose highest probability is at or above this is `high`"),
  enforce: described(Schema.Boolean, "False: shadow mode, which records scores and labels only"),
  scorePrivate: described(Schema.Boolean, "Whether private channels are scored (their text goes to the classifier)"),
  policyScope: opt(described(Schema.String, "The scope of the policy that applies; absent when the defaults do")),
  classifierLinked: described(Schema.Boolean, "Whether a classifier is linked; without one, nothing is scored"),
  model: Schema.String,
  maxTextChars: described(Schema.Finite, "Characters of a message's text sent to the classifier"),
  queue: Schema.Struct({
    pending: Schema.Finite,
    scored: Schema.Finite,
    low: Schema.Finite,
    high: Schema.Finite,
    failed: Schema.Finite,
    skipped: Schema.Finite,
    held: described(Schema.Finite, "Messages whose wake waits on a score where risk is enforced"),
  }),
  lastError: opt(described(Schema.String, "The latest classifier error on a revision still pending or failed")),
});

export const Status = Tool.make("risk.status", {
  description:
    "Show the prompt-injection risk policy that applies to a scope (threshold, enforce or shadow, scorePrivate), its queue (pending, scored low and high, failed, skipped, held wakes) in channels you can read, the last classifier error, and whether a classifier is linked.",
  parameters: Schema.Struct({ scope: opt(ScopeField), as: ReadAsField }),
  success: RiskStatus,
  failure: BoardFailure,
}).annotate(Tool.Readonly, true);

export const Configure = Tool.make("risk.configure", {
  description:
    "Set the prompt-injection risk policy for a scope (`/`, a channel, or a subtree such as `www/`; the most specific wins). `threshold` (default 0.5) is the probability at which a score is `high`; `enforce` (default false, shadow mode) makes high, pending and failed scores hold tasks and wakes there; `scorePrivate` (default false) also sends private channels' text to the classifier. Omitted fields keep the scope's current values. Takes `manage` on the scope. Only on the board's page; agents get `page_only`.",
  parameters: Schema.Struct({
    scope: ScopeField,
    threshold: opt(described(Schema.Finite, "0-1, exclusive of 0")),
    enforce: opt(Schema.Boolean),
    scorePrivate: opt(Schema.Boolean),
  }),
  success: RiskStatus,
  failure: BoardFailure,
});

export const Rescore = Tool.make("risk.rescore", {
  description:
    "Score a message's current revision for prompt-injection risk again, such as after it `failed`, or after a policy turned `enforce` off and its wake is still held. Takes `manage` in its channel. A private channel's message is scored only where `scorePrivate` is on. Fails `classifier_not_linked` while the board has no classifier.",
  parameters: Schema.Struct({ id: described(Schema.String, "The message id"), ...WriteAsFields }),
  success: S.Message,
  failure: BoardFailure,
});

export const status = (db: Db, linked: boolean, input: Tool.Parameters<typeof Status>) =>
  readAs(db, input, (actor) => Effect.flatMap(pure(() => validateScope(input.scope ?? "/")), (scope) => riskStatus(db, scope, actor, linked)));

export const configure = (db: Db, linked: boolean, input: Tool.Parameters<typeof Configure>) =>
  configureScope(db, input, "its risk policy", (actor, scope, now) =>
    Effect.gen(function* () {
      if (input.threshold !== undefined && !(input.threshold > 0 && input.threshold <= 1)) {
        return yield* boardError("invalid_input", "`threshold` is a probability above 0 and at most 1.");
      }
      const before = yield* db.first<{ threshold: number; enforce: number; score_private: number }>(
        "SELECT threshold, enforce, score_private FROM risk_policies WHERE scope = ?",
        scope,
      );
      const next = {
        threshold: input.threshold ?? before?.threshold ?? DEFAULT_THRESHOLD,
        enforce: input.enforce ?? before?.enforce === 1,
        scorePrivate: input.scorePrivate ?? before?.score_private === 1,
      };
      yield* db.run(
        `INSERT INTO risk_policies (scope, threshold, enforce, score_private, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET threshold = excluded.threshold, enforce = excluded.enforce,
           score_private = excluded.score_private, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        scope,
        next.threshold,
        next.enforce ? 1 : 0,
        next.scorePrivate ? 1 : 0,
        actor.id,
        now,
      );
      yield* relabel(db, scope);
      yield* appendEvent(db, { type: "risk.configured", actor, channel: scopeChannel(scope), payload: { scope, ...next } }, now);
      return yield* riskStatus(db, scope, actor, linked);
    }),
  );

/** Queue the message's current revision again, as new; the caller starts its scoring after the transaction (`scoreQueued`). */
export const rescore = (db: Db, linked: boolean, input: Tool.Parameters<typeof Rescore>) =>
  Effect.gen(function* () {
    if (!linked) {
      return yield* boardError("classifier_not_linked", "The board has no classifier yet: an admin links a Cloudflare account to the app for everyone (its `classifier` account), on the app's page in Executor.");
    }
    return yield* transactAs(db, input, (actor, now) =>
      Effect.gen(function* () {
        const row = yield* getMessageRow(db, input.id);
        yield* requireAccess(db, actor, row.channel, "manage");
        if (row.deleted_at !== null) return yield* boardError("message_deleted", `${row.id} was deleted.`);
        if (!(yield* queueRisk(db, row.id, now, { force: true })).queued) {
          return yield* boardError("not_scorable", `#${row.channel} is private and its risk policy doesn't score private channels (\`scorePrivate\`).`);
        }
        return yield* hydrateOne(db, row.id, actor.id);
      }),
    );
  });
