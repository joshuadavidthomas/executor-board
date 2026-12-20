/**
 * Trust for content synced in from GitHub, modeled on Mitchell Hashimoto's
 * Vouch (https://github.com/mitchellh/vouch). Each synced repository has a
 * policy (`sync_repos.trust_policy`), and may keep a vouch list in VOUCHED.td
 * or .github/VOUCHED.td, which maintainers manage with Vouch's own GitHub
 * Actions; the board only reads it (vouch.ts).
 *
 * Each inbound message has its own trust, computed when it's read from what
 * sync stored at ingest (the author's login, `author_association` and whether
 * it's a bot), the repository's policy and its cached list. So a change to the
 * policy or the list applies to later reads and claims. Whether a message
 * wakes agents is decided once, at ingest (messages.ts).
 *
 *   trusted      behaves like board content
 *   quarantined  no inbox items for profiles, no profile `wait`, and a
 *                thread rooted in it can't become a task or be claimed
 *                (`tasks.promote` writes a task of your own instead)
 *   denounced    all of that, and profiles read it withheld; it can't be promoted
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import { boardError, type BoardError } from "./errors.ts";

export const TRUST_POLICIES = ["quarantine", "vouch", "open"] as const;
export type TrustPolicy = (typeof TRUST_POLICIES)[number];
export type Trust = "trusted" | "quarantined" | "denounced";
export type TrustReason = "collaborator" | "bot" | "vouched" | "unknown" | "denounced" | "policy-open" | "policy-quarantine";
export type MessageTrust = { trust: Trust; trustReason: TrustReason };

/** SQL true when the actor id in `column` is a synced GitHub user, `github:<id>`. */
export const externalActorSql = (column: string) => `(${column} = 'github' OR ${column} LIKE 'github:%')`;

/** The associations Vouch lets through without a list entry, as `author_association` names them. */
const COLLABORATOR_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

const TRUSTED_REASONS: readonly TrustReason[] = ["collaborator", "bot", "vouched", "policy-open"];

const trustFor = (reason: TrustReason): Trust =>
  reason === "denounced" ? "denounced" : TRUSTED_REASONS.includes(reason) ? "trusted" : "quarantined";

/**
 * The one statement of the trust rule: SQL giving the trust reason of the
 * message whose id is `idExpr`, or NULL for content written on the board. A
 * denounced author is denounced under every policy, collaborators included. A
 * repository that's no longer linked counts as `vouch`.
 */
export function trustReasonSql(idExpr: string): string {
  return `(SELECT CASE
      WHEN NOT ${externalActorSql("tm.author")} THEN NULL
      WHEN tv.status = 'denounced' THEN 'denounced'
      WHEN tr.trust_policy = 'quarantine' THEN 'policy-quarantine'
      WHEN tr.trust_policy = 'open' THEN 'policy-open'
      WHEN tc.author_association IN (${COLLABORATOR_ASSOCIATIONS.map((a) => `'${a}'`).join(", ")}) THEN 'collaborator'
      WHEN tc.author_bot = 1 THEN 'bot'
      WHEN tv.status = 'vouched' THEN 'vouched'
      ELSE 'unknown' END
    FROM messages tm
    LEFT JOIN sync_copies tc ON tc.message_id = tm.id AND tc.provider = 'github'
    LEFT JOIN sync_repos tr ON tr.provider = 'github' AND tr.repo = tc.repo
    LEFT JOIN vouch_entries tv ON tv.repo = tc.repo AND tv.handle_lower = lower(tc.author_login)
    WHERE tm.id = ${idExpr})`;
}

/** SQL true when the message `idExpr` names is board content or trusted GitHub content. */
export const trustedSql = (idExpr: string) =>
  `COALESCE(${trustReasonSql(idExpr)}, 'board') IN ('board', ${TRUSTED_REASONS.map((r) => `'${r}'`).join(", ")})`;

/** The trust of each external message among `ids`; board content has none. */
export const trustOf = (db: Db, ids: readonly string[]): Effect.Effect<Map<string, MessageTrust>> =>
  ids.length === 0
    ? Effect.succeed(new Map())
    : Effect.map(
        db.all<{ id: string; reason: TrustReason | null }>(
          `SELECT j.value AS id, ${trustReasonSql("j.value")} AS reason FROM json_each(?) j`,
          JSON.stringify(ids),
        ),
        (rows) => new Map(rows.flatMap((r) => (r.reason ? [[r.id, { trust: trustFor(r.reason), trustReason: r.reason }] as const] : []))),
      );

/** The trust of an external message; board content has none. */
export const trustOfMessage = (db: Db, id: string): Effect.Effect<MessageTrust | undefined> =>
  Effect.map(trustOf(db, [id]), (trust) => trust.get(id));

/**
 * Fail `external_root` unless the thread rooted at `root` may be worked as a
 * task: board content, or trusted GitHub content. Converting a thread, every
 * claim step and approving check this, so a task made before its root lost
 * trust can't be claimed, or approved, either.
 */
export const requireTrustedRoot = (db: Db, root: string, doing: "convert" | "claim" | "approve"): Effect.Effect<void, BoardError> =>
  Effect.gen(function* () {
    const t = yield* trustOfMessage(db, root);
    if (!t || t.trust === "trusted") return;
    const why = `came in from GitHub and is ${t.trust} (${t.trustReason})`;
    const promote = "Write the work yourself with tasks.promote, which links back to it.";
    return yield* boardError(
      "external_root",
      doing === "convert"
        ? `${root} ${why}, so it can't become a task as it is. Read it, then ${promote.charAt(0).toLowerCase()}${promote.slice(1)}`
        : doing === "approve"
          ? `Task ${root} is rooted in a message that ${why}; an approval doesn't override trust. ${promote}`
          : `Task ${root} is rooted in a message that ${why}, so it can't be claimed. ${promote}`,
    );
  });
