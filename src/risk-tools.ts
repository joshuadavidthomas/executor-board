import {
  boolean,
  mutation,
  number,
  object,
  query,
  router,
  string,
  workflow,
  type MutationContext,
  type WorkflowContext,
  type WorkflowStep,
} from "apps";
import { canManageScope, hiddenChannels, loadAccess, requireAccess, validateScope } from "./access.js";
import { appendEvent, getMessageRow, hydrateOne } from "./board.js";
import { CLEF_MODEL, clefClassifier, type ClassifierAccount } from "./classifier.js";
import { account, As, transactAs, type M, type Q } from "./common.js";
import { BoardError } from "./errors.js";
import { describeActor, type Actor } from "./identity.js";
import { emitPosted } from "./messages.js";
import type { requirements } from "./requirements.js";
import {
  claimFresh,
  DEFAULT_THRESHOLD,
  dueRow,
  dueRows,
  MAX_RISK_TEXT,
  policyFor,
  queueRisk,
  recordOutcome,
  relabel,
  riskState,
  type Outcome,
  type Released,
} from "./risk.js";
import * as S from "./schema.js";

// The risk classifier's background work and tools; the rules are in risk.ts.

/** The workflow a write starts to score what it queued, by this name in index.ts. */
export const SCORE_WORKFLOW = "scoreRisk";

type AppMutation = MutationContext<typeof requirements, "app">;

/** What scoring needs from a context: storage, the classifier account, fetch, and events to announce what it releases. */
type ScoreContext = Pick<AppMutation, "sql" | "fetch" | "events"> & { app: { accounts: unknown }; signal?: AbortSignal | undefined };

/** The classifier account linked to the board for everyone, if any. */
export function classifierAccount(ctx: { app: { accounts: unknown } }): ClassifierAccount | undefined {
  return (ctx.app.accounts as { classifier?: readonly ClassifierAccount[] }).classifier?.[0];
}

/** Announce messages whose held wake a score released, as their writes would have. */
function announce(ctx: ScoreContext, released: readonly Released[]) {
  for (const r of released) {
    const a = ctx.sql
      .exec<{ id: string; principal: string; profile: string | null; handle: string; display_name: string | null }>(
        "SELECT id, principal, profile, handle, display_name FROM actors WHERE id = ?",
        r.author,
      )
      .toArray()[0];
    const actor: Actor = a
      ? { id: a.id, principal: a.principal, profile: a.profile, handle: a.handle, displayName: a.display_name }
      : { id: r.author, principal: r.author, profile: null, handle: r.author, displayName: null };
    emitPosted(ctx as unknown as M, actor, hydrateOne(ctx.sql, r.id, "board"));
  }
}

/**
 * Score one queued revision: read it, ask the classifier with no transaction
 * open, then record the outcome in one transaction, so it can run as a
 * workflow step. A row that isn't pending, or a revision that's no longer
 * the message's, is left alone or skipped without asking the model.
 */
export async function scoreMessage(ctx: ScoreContext, id: string, revision: number): Promise<string> {
  const due = dueRow(ctx.sql, id, revision);
  if (!due || due.status !== "pending") return due?.status ?? "missing";
  const current = ctx.sql.exec<{ revision: number }>("SELECT revision FROM messages WHERE id = ?", id).toArray()[0]?.revision;
  const state = current === revision ? riskState(ctx.sql, id) : undefined;
  const linked = classifierAccount(ctx);
  let outcome: Outcome;
  if (!state) outcome = { kind: "error", error: "superseded or deleted" }; // recordOutcome skips it
  else if (!linked) outcome = { kind: "unlinked" };
  else {
    try {
      outcome = { kind: "scored", classification: await clefClassifier(ctx.fetch, linked).classify(state, ctx.signal) };
    } catch (error) {
      outcome = { kind: "error", error: error instanceof Error ? error.message : String(error) };
    }
  }
  const released = ctx.sql.transaction((sql) => recordOutcome(sql, id, revision, outcome));
  announce(ctx, released);
  return dueRow(ctx.sql, id, revision)?.status ?? "unscored";
}

type StartContext = Pick<M, "sql"> & ScoreContext & { workflows?: Pick<M["workflows"], "start"> | undefined };

/**
 * After a write's transaction: start a workflow for each revision it queued,
 * keyed `messageId:revision`, so it's scored now. Starting is never part of
 * the transaction; a start that fails leaves the row to the sweeper. With no
 * classifier linked, nothing starts (risk.ts says what happens instead).
 */
export async function startScoring(ctx: StartContext): Promise<void> {
  const linked = classifierAccount(ctx) !== undefined;
  const { start, released } = ctx.sql.transaction((sql) => claimFresh(sql, linked));
  announce(ctx, released);
  for (const row of start) {
    try {
      await ctx.workflows?.start({ workflow: SCORE_WORKFLOW, input: { id: row.id, revision: row.revision }, key: `${row.id}:${row.revision}` });
    } catch (error) {
      console.warn(`board: couldn't start risk scoring for ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const ScoreInput = object({
  id: string({ description: "The message id" }),
  revision: number({ description: "The revision to score; a result for an older revision is ignored" }),
});

/** The workflow's one step: also a tool, since steps run registered mutations. It only scores what's queued. */
export const score = mutation(
  {
    description:
      "Score one queued revision of a message for prompt-injection risk now, as the board does in the background after a write. Does nothing unless that revision is queued (pending) and still the message's current one.",
    input: ScoreInput,
    output: object({ status: string({ description: "The row's status afterwards: pending, scored, failed or skipped" }) }),
  },
  async (ctx: AppMutation, input) => ({ status: await scoreMessage(ctx, input.id, input.revision) }),
);

/** The workflow body: one step that runs `score`. Exported so tests can drive it with their own step. */
export const runScoring = (step: Pick<WorkflowStep<typeof requirements, "app">, "runMutation">, input: { id: string; revision: number }) =>
  step.runMutation("score", score, input, { timeout: "2 minutes", retries: { limit: 2, delay: "10 seconds", backoff: "exponential" } });

export const scoreRisk = workflow(
  { description: "Score a message's revision for prompt-injection risk, right after the write that queued it.", input: ScoreInput },
  async (ctx: WorkflowContext<typeof requirements, "app">, input) => runScoring(ctx.step, input),
);

export const sweep = mutation(
  {
    description:
      "Score revisions still waiting for a prompt-injection risk score: ones whose workflow didn't finish, and failed attempts due for a retry (30s, 1m, 2m, 4m apart; 5 attempts). The board runs this every minute.",
    input: object({}),
    output: object({ tried: number() }),
  },
  async (ctx: AppMutation) => {
    const due = dueRows(ctx.sql, Date.now());
    for (const row of due) await scoreMessage(ctx, row.id, row.revision);
    return { tried: due.length };
  },
);

// ---------------------------------------------------------------------------
// Policy and status

const ScopeField = string({ description: "`/` for the whole board, a channel such as `dev`, or a subtree such as `www/`" });

type Counts = { pending: number; scored: number; low: number; high: number; failed: number; skipped: number; held: number };

/** A scope's policy, its queue as the caller may see it, and whether a classifier is linked. */
function riskStatus(ctx: Q | M, scope: string, viewer: Actor) {
  const sql = ctx.sql;
  const policy = policyFor(sql, scope);
  const hidden = new Set(hiddenChannels(sql, loadAccess(sql, viewer)));
  const inScope = (channel: string) =>
    !hidden.has(channel) && (scope === "/" || channel === scope || (scope.endsWith("/") && (channel === scope.slice(0, -1) || channel.startsWith(scope))));
  const thresholds: Record<string, number> = {};
  for (const { path } of sql.exec<{ path: string }>("SELECT path FROM channels").toArray()) thresholds[path] = policyFor(sql, path).threshold;
  const counts: Counts = { pending: 0, scored: 0, low: 0, high: 0, failed: 0, skipped: 0, held: 0 };
  for (const r of sql
    .exec<{ channel: string; status: keyof Counts; high: number; held: number; n: number }>(
      `SELECT m.channel, r.status, SUM(CASE WHEN r.status = 'scored' AND r.max_score >= COALESCE(json_extract(?, '$."' || m.channel || '"'), ?) THEN 1 ELSE 0 END) AS high,
         SUM(r.deferred) AS held, COUNT(*) AS n
       FROM message_risk r JOIN messages m ON m.id = r.message_id GROUP BY m.channel, r.status`,
      JSON.stringify(thresholds),
      DEFAULT_THRESHOLD,
    )
    .toArray()) {
    if (!inScope(r.channel)) continue;
    counts[r.status] += r.n;
    counts.held += r.held;
    if (r.status === "scored") {
      counts.high += r.high;
      counts.low += r.n - r.high;
    }
  }
  const lastError = sql
    .exec<{ channel: string; last_error: string; next_at: number }>(
      `SELECT m.channel, r.last_error, r.next_at FROM message_risk r JOIN messages m ON m.id = r.message_id
       WHERE r.last_error IS NOT NULL AND r.status IN ('pending', 'failed') ORDER BY r.next_at DESC LIMIT 50`,
    )
    .toArray()
    .find((r) => inScope(r.channel));
  return {
    scope,
    threshold: policy.threshold,
    enforce: policy.enforce,
    scorePrivate: policy.scorePrivate,
    ...(policy.scope ? { policyScope: policy.scope } : {}),
    classifierLinked: classifierAccount(ctx) !== undefined,
    model: CLEF_MODEL,
    maxTextChars: MAX_RISK_TEXT,
    queue: counts,
    ...(lastError ? { lastError: lastError.last_error } : {}),
  };
}

const RiskStatus = object({
  scope: string(),
  threshold: number({ description: "A revision whose highest probability is at or above this is `high`" }),
  enforce: boolean({ description: "False: shadow mode, which records scores and labels only" }),
  scorePrivate: boolean({ description: "Whether private channels are scored (their text goes to Cloudflare)" }),
  policyScope: string({ description: "The scope of the policy that applies; absent when the defaults do" }).optional(),
  classifierLinked: boolean({ description: "Whether a Cloudflare account is linked; without one, nothing is scored" }),
  model: string(),
  maxTextChars: number({ description: "Characters of a message's text sent to the classifier" }),
  queue: object({
    pending: number(),
    scored: number(),
    low: number(),
    high: number(),
    failed: number(),
    skipped: number(),
    held: number({ description: "Messages whose wake waits on a score where risk is enforced" }),
  }),
  lastError: string({ description: "The latest classifier error on a revision still pending or failed" }).optional(),
});

export const configure = mutation(
  {
    description:
      "Set the prompt-injection risk policy for a scope (`/`, a channel, or a subtree such as `www/`; the most specific wins). `threshold` (default 0.5) is the probability at which a score is `high`; `enforce` (default false, shadow mode) makes high, pending and failed scores hold tasks and wakes there; `scorePrivate` (default false) also sends private channels' text to the classifier. Omitted fields keep the scope's current values. Takes `manage` on the scope.",
    input: object({
      scope: ScopeField,
      threshold: number({ description: "0-1, exclusive of 0" }).optional(),
      enforce: boolean().optional(),
      scorePrivate: boolean().optional(),
      as: As,
    }),
    output: RiskStatus,
  },
  async (ctx: M, input) =>
    transactAs(ctx, input.as, (sql, actor) => {
      const scope = validateScope(input.scope);
      if (!canManageScope(loadAccess(sql, actor), scope)) {
        throw new BoardError("forbidden", `You can't manage ${scope === "/" ? "the board" : scope}; setting its risk policy takes \`manage\` there.`);
      }
      if (input.threshold !== undefined && !(input.threshold > 0 && input.threshold <= 1)) {
        throw new BoardError("invalid_input", "`threshold` is a probability above 0 and at most 1.");
      }
      const before = sql
        .exec<{ threshold: number; enforce: number; score_private: number }>(
          "SELECT threshold, enforce, score_private FROM risk_policies WHERE scope = ?",
          scope,
        )
        .toArray()[0];
      const next = {
        threshold: input.threshold ?? before?.threshold ?? DEFAULT_THRESHOLD,
        enforce: input.enforce ?? before?.enforce === 1,
        scorePrivate: input.scorePrivate ?? before?.score_private === 1,
      };
      sql.exec(
        `INSERT INTO risk_policies (scope, threshold, enforce, score_private, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET threshold = excluded.threshold, enforce = excluded.enforce,
           score_private = excluded.score_private, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        scope,
        next.threshold,
        next.enforce ? 1 : 0,
        next.scorePrivate ? 1 : 0,
        actor.id,
        Date.now(),
      );
      relabel(sql, scope);
      appendEvent(sql, {
        type: "risk.configured",
        actor,
        channel: scope === "/" ? null : scope.replace(/\/$/, ""),
        payload: { scope, ...next },
      });
      return riskStatus(ctx, scope, actor);
    }),
);

export const status = query(
  {
    description:
      "Show the prompt-injection risk policy that applies to a scope (threshold, enforce or shadow, scorePrivate), its queue (pending, scored low and high, failed, skipped, held wakes) in channels you can read, the last classifier error, and whether a classifier account is linked.",
    input: object({ scope: ScopeField.optional(), as: As }),
    output: RiskStatus,
  },
  async (ctx: Q, input) => riskStatus(ctx, validateScope(input.scope ?? "/"), describeActor(account(ctx), input.as)),
);

export const rescore = mutation(
  {
    description:
      "Score a message's current revision for prompt-injection risk again, such as after a failure. Takes `manage` in its channel. A private channel's message is scored only where `scorePrivate` is on.",
    input: object({ id: string({ description: "The message id" }), as: As }),
    output: S.Message,
  },
  async (ctx: M, input) => {
    if (!classifierAccount(ctx)) {
      throw new BoardError("classifier_not_linked", "Link a Cloudflare account to the board for everyone first (the app's `classifier` account requirement).");
    }
    const actor = transactAs(ctx, input.as, (sql, actor) => {
      const row = getMessageRow(sql, input.id);
      requireAccess(sql, actor, row.channel, "manage");
      if (row.deleted_at !== null) throw new BoardError("message_deleted", `${row.id} was deleted.`);
      if (!queueRisk(sql, row.id, { force: true }).queued) {
        throw new BoardError("not_scorable", `#${row.channel} is private and its risk policy doesn't score private channels (\`scorePrivate\`).`);
      }
      return actor;
    });
    await startScoring(ctx);
    return hydrateOne(ctx.sql, input.id, actor.id);
  },
);

export const riskTools = router(
  { configure, status, rescore, score, sweep },
  {
    title: "Risk",
    description:
      "A prompt-injection classifier that scores what agents may act on. Shadow mode by default: it records scores and the `board.risk` label, and holds work only where a policy enforces.",
  },
);
