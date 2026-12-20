/** Setting a policy on a scope: page-only, and takes `manage` on the scope. */
import { Effect, Schema } from "effect";
import { transactAsPage } from "../acting.ts";
import { canManageScope, loadAccess, validateScope } from "../access.ts";
import type { Db } from "../db.ts";
import { boardError, pure, type BoardError } from "../errors.ts";
import type { Actor } from "../identity.ts";

export const ScopeField = Schema.String.annotate({
  description: "`/` for the whole board, a channel such as `dev`, or a subtree such as `www/`",
});

/** The channel an event about `scope` is logged in: its base, or none for the whole board. */
export const scopeChannel = (scope: string) => (scope === "/" ? null : scope.replace(/\/$/, ""));

/** Run `work` on a scope the caller manages, as the member on the board's page, in one transaction. */
export const configureScope = <A, E>(
  db: Db,
  input: { scope: string },
  policy: string,
  work: (actor: Actor, scope: string, now: number) => Effect.Effect<A, E>,
): Effect.Effect<A, E | BoardError> =>
  transactAsPage(db, `set ${policy}`, (actor, now) =>
    Effect.gen(function* () {
      const scope = yield* pure(() => validateScope(input.scope));
      if (!canManageScope(yield* loadAccess(db, actor), scope)) {
        return yield* boardError("forbidden", `You can't manage ${scope === "/" ? "the board" : scope}; setting ${policy} takes \`manage\` there.`);
      }
      return yield* work(actor, scope, now);
    }),
  );
