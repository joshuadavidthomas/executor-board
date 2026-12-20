/**
 * SQL for picking messages: labels and channels. Range comparisons instead of
 * LIKE, whose patterns are capped at 50 bytes.
 */
import { leaseLapsedSql } from "./tasks/state.ts";
import { validateChannel, validateLabelKey } from "./validate.ts";

export type Clause = { sql: string; bindings: (string | number)[] };

/**
 * A label row's value as callers see it, over a `labels` alias: a claimed
 * task whose lease ran out reads as `board.task=ready` even before the sweep
 * records it. Binds now as its one `?`, read from Effect's Clock (legacy read
 * SQLite's own clock, which a test can't move).
 */
export function labelValueSql(alias: string): string {
  return `(CASE WHEN ${alias}.key = 'board.task' AND ${alias}.value = 'claimed' AND EXISTS (
    SELECT 1 FROM tasks lt WHERE lt.id = ${alias}.message_id AND ${leaseLapsedSql("lt", "?")})
    THEN 'ready' ELSE ${alias}.value END)`;
}

/** Parse a filter such as `state`, `state=open` or `state=open|draft`. */
export function parseLabelFilter(raw: string): { key: string; values: string[] | null } {
  const eq = raw.indexOf("=");
  const key = validateLabelKey(eq === -1 ? raw : raw.slice(0, eq), { allowReserved: true });
  return { key, values: eq === -1 ? null : raw.slice(eq + 1).split("|") };
}

/** SQL true when one of the messages has a label matching the filter, as it reads at `now`. */
export function labelFilterSql(raw: string, messageIds: string[], now: number): Clause {
  const { key, values } = parseLabelFilter(raw);
  return {
    sql: `EXISTS (SELECT 1 FROM labels lf WHERE lf.message_id IN (${messageIds.join(", ")}) AND lf.key = ?
            AND (? = '*' OR ${labelValueSql("lf")} IN (SELECT value FROM json_each(?))))`,
    bindings: [key, values === null ? "*" : "", now, JSON.stringify(values ?? [])],
  };
}

/** Channel selectors: "dev" is one channel, "www/" is www and its subtree. */
export function channelSelector(column: string, target: string | undefined): { sql: string; bindings: string[] } {
  if (target === undefined || target === "" || target === "/") return { sql: "1", bindings: [] };
  if (target.endsWith("/")) {
    const base = validateChannel(target.slice(0, -1));
    return {
      sql: `(${column} = ? OR (${column} >= ? AND ${column} < ?))`,
      bindings: [base, `${base}/`, `${base}0`],
    };
  }
  return { sql: `${column} = ?`, bindings: [validateChannel(target)] };
}
