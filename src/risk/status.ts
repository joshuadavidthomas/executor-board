/** A scope's risk policy and its queue, as a caller may see it. Inside a transaction. */
import { Effect } from "effect";
import { hiddenChannels, loadAccess } from "../access.ts";
import type { Db } from "../db.ts";
import type { Actor } from "../identity.ts";
import { CLEF_MODEL } from "./classifier.ts";
import { DEFAULT_THRESHOLD, pickPolicy, policyRows } from "./policy.ts";
import { MAX_RISK_TEXT } from "./score.ts";

type Counts = { pending: number; scored: number; low: number; high: number; failed: number; skipped: number; held: number };

const inScopeOf = (scope: string, hidden: Set<string>) => (channel: string) =>
  !hidden.has(channel) &&
  (scope === "/" || channel === scope || (scope.endsWith("/") && (channel === scope.slice(0, -1) || channel.startsWith(scope))));

/** The queue's rows by status in the channels `inScope` keeps; a scored row is low or high by its channel's threshold. */
const queueCounts = (db: Db, inScope: (channel: string) => boolean) =>
  Effect.gen(function* () {
    const policies = yield* policyRows(db);
    const thresholds: Record<string, number> = {};
    for (const { path } of yield* db.all<{ path: string }>("SELECT path FROM channels")) thresholds[path] = pickPolicy(policies, path).threshold;
    const counts: Counts = { pending: 0, scored: 0, low: 0, high: 0, failed: 0, skipped: 0, held: 0 };
    const rows = yield* db.all<{ channel: string; status: keyof Counts; high: number; held: number; n: number }>(
      `SELECT m.channel, r.status, SUM(CASE WHEN r.status = 'scored' AND r.max_score >= COALESCE(json_extract(?, '$."' || m.channel || '"'), ?) THEN 1 ELSE 0 END) AS high,
         SUM(r.deferred) AS held, COUNT(*) AS n
       FROM message_risk r JOIN messages m ON m.id = r.message_id GROUP BY m.channel, r.status`,
      JSON.stringify(thresholds),
      DEFAULT_THRESHOLD,
    );
    for (const r of rows.filter((r) => inScope(r.channel))) {
      counts[r.status] += r.n;
      counts.held += r.held;
      if (r.status === "scored") {
        counts.high += r.high;
        counts.low += r.n - r.high;
      }
    }
    return counts;
  });

/** A scope's policy, its queue as the caller may see it, and whether a classifier is linked. */
export const riskStatus = (db: Db, scope: string, viewer: Actor, linked: boolean) =>
  Effect.gen(function* () {
    const policy = pickPolicy(yield* policyRows(db), scope);
    const inScope = inScopeOf(scope, new Set(yield* hiddenChannels(db, yield* loadAccess(db, viewer))));
    const errors = yield* db.all<{ channel: string; last_error: string }>(
      `SELECT m.channel, r.last_error FROM message_risk r JOIN messages m ON m.id = r.message_id
       WHERE r.last_error IS NOT NULL AND r.status IN ('pending', 'failed') ORDER BY r.next_at DESC LIMIT 50`,
    );
    const lastError = errors.find((r) => inScope(r.channel));
    return {
      scope,
      threshold: policy.threshold,
      enforce: policy.enforce,
      scorePrivate: policy.scorePrivate,
      ...(policy.scope ? { policyScope: policy.scope } : {}),
      classifierLinked: linked,
      model: CLEF_MODEL,
      maxTextChars: MAX_RISK_TEXT,
      queue: yield* queueCounts(db, inScope),
      ...(lastError ? { lastError: lastError.last_error } : {}),
    };
  });
