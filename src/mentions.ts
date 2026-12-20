/**
 * Mentions. "@handle" naming exactly one actor becomes "@[actor-id]" in the
 * stored text; anything else stays plain text and warns. Code spans and code
 * blocks never mention. A handle is settled among the actors the writer can
 * see, so a write never reveals an actor `actors` wouldn't list.
 */
import { Effect } from "effect";
import type { Clause } from "./selectors.ts";
import type { Db } from "./db.ts";

const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
const MENTION = /(^|[^\w@/])@(\[[^\]\s]+\]|[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9-]*)?)/gi;

export type MentionResult = { text: string; mentioned: string[]; warnings: string[] };

/** What one `@target` resolves to: an actor id, or a warning. */
type Resolved = { id: string; rewrite: boolean } | { warning: string };

/** `@[actor-id]`: a mention when the id is a visible actor; kept as written either way. */
const byId = (db: Db, visible: Clause, target: string): Effect.Effect<Resolved> => {
  const id = target.slice(1, -1);
  return Effect.map(
    db.first(`SELECT 1 FROM actors a WHERE a.id = ? AND ${visible.sql}`, id, ...visible.bindings),
    (row): Resolved => (row ? { id, rewrite: false } : { warning: `@[${id}] names no actor on this board; it mentions no one.` }),
  );
};

/** `@handle`: stored by id when it names exactly one visible actor, else left as plain text. */
const byHandle = (db: Db, visible: Clause, target: string): Effect.Effect<Resolved> =>
  Effect.map(
    db.all<{ id: string }>(
      `SELECT a.id FROM actors a WHERE a.handle_lower = ? AND ${visible.sql} LIMIT 2`,
      target.toLowerCase(),
      ...visible.bindings,
    ),
    (matches): Resolved => {
      if (matches.length === 1) return { id: matches[0]!.id, rewrite: true };
      return {
        warning:
          matches.length === 0
            ? `@${target} matches no actor; it stays plain text.`
            : `@${target} matches several actors; use @[actor-id] to pick one.`,
      };
    },
  );

/** Every `@target` outside code, in order. */
function targetsIn(text: string): string[] {
  return text
    .split(CODE)
    .flatMap((part, index) => (index % 2 === 1 ? [] : [...part.matchAll(MENTION)].map((m) => m[2]!)));
}

/** Resolve mentions among the actors the writer can see (`visible`, SQL over alias `a`). */
export const resolveMentions = (
  db: Db,
  text: string,
  visible: Clause = { sql: "1", bindings: [] },
): Effect.Effect<MentionResult> =>
  Effect.gen(function* () {
    const resolved = new Map<string, Resolved>();
    for (const target of new Set(targetsIn(text))) {
      resolved.set(target, yield* target.startsWith("[") ? byId(db, visible, target) : byHandle(db, visible, target));
    }
    const mentioned = new Set<string>();
    const warnings: string[] = [];
    const rewrite = (whole: string, lead: string, target: string) => {
      const r = resolved.get(target)!;
      if ("warning" in r) {
        warnings.push(r.warning);
        return whole;
      }
      mentioned.add(r.id);
      return r.rewrite ? `${lead}@[${r.id}]` : whole;
    };
    // Odd parts are code, where nothing is a mention.
    const out = text.split(CODE).map((part, index) => (index % 2 === 1 ? part : part.replace(MENTION, rewrite)));
    return { text: out.join(""), mentioned: [...mentioned], warnings };
  });

export function renderText(stored: string, handles: Map<string, string>): string {
  return stored.replace(/@\[([^\]\s]+)\]/g, (whole, id: string) => {
    const handle = handles.get(id);
    return handle ? `@${handle}` : whole;
  });
}
