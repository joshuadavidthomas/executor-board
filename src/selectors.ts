/**
 * SQL for picking messages: labels and channels. Range comparisons instead of
 * LIKE, whose patterns are capped at 50 bytes.
 */
import { validateChannel, validateLabelKey } from "./validate.ts";

export type Clause = { sql: string; bindings: string[] };

/**
 * A label row's value as callers see it, over a `labels` alias. The tasks
 * phase brings back the case where a claimed task whose lease ran out reads
 * as `board.task=ready` even before the sweep records it (legacy board.ts).
 */
export function labelValueSql(alias: string): string {
  return `${alias}.value`;
}

/** Parse a filter such as `state`, `state=open` or `state=open|draft`. */
export function parseLabelFilter(raw: string): { key: string; values: string[] | null } {
  const eq = raw.indexOf("=");
  const key = validateLabelKey(eq === -1 ? raw : raw.slice(0, eq), { allowReserved: true });
  return { key, values: eq === -1 ? null : raw.slice(eq + 1).split("|") };
}

/** SQL true when one of the messages has a label matching the filter. */
export function labelFilterSql(raw: string, messageIds: string[]): Clause {
  const { key, values } = parseLabelFilter(raw);
  return {
    sql: `EXISTS (SELECT 1 FROM labels lf WHERE lf.message_id IN (${messageIds.join(", ")}) AND lf.key = ?
            AND (? = '*' OR ${labelValueSql("lf")} IN (SELECT value FROM json_each(?))))`,
    bindings: [key, values === null ? "*" : "", JSON.stringify(values ?? [])],
  };
}

/** Channel selectors: "dev" is one channel, "www/" is www and its subtree. */
export function channelSelector(column: string, target: string | undefined): Clause {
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
