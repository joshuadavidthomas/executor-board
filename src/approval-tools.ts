import { mutation, object, query, router, string } from "apps";
import { validateScope } from "./access.js";
import { configureScope } from "./access-tools.js";
import { APPROVAL_REQUIRES, approvalPolicyFor, type ApprovalRequire } from "./approval.js";
import { appendEvent } from "./board.js";
import { As, type M, type Q } from "./common.js";
import { BoardError } from "./errors.js";

// Approval policies per scope; approving a task is `tasks.approve` (tasks.ts),
// and the rules are in approval.ts.

const ScopeField = string({ description: "`/` for the whole board, a channel such as `dev`, or a subtree such as `www/`" });

const ApprovalStatus = object({
  scope: string(),
  require: string({
    description:
      "`none` (approval only where trust or risk asks for it), `agent-created` (also every task a profile owns) or `all` (every task)",
  }),
  policyScope: string({ description: "The scope of the policy that applies; absent when the default (`none`) does" }).optional(),
});

const statusOf = (sql: Q["sql"], scope: string) => {
  const policy = approvalPolicyFor(sql, scope);
  return { scope, require: policy.require, ...(policy.scope ? { policyScope: policy.scope } : {}) };
};

export const configure = mutation(
  {
    description:
      "Set which tasks need a member's approval before they're claimed, for a scope (`/`, a channel, or a subtree such as `www/`; the most specific wins): `none` (the default; only where trust or risk asks), `agent-created` (also every task a profile owns) or `all`. Takes `manage` on the scope.",
    input: object({
      scope: ScopeField,
      require: string({ description: "`none`, `agent-created` or `all`" }),
      as: As,
    }),
    output: ApprovalStatus,
  },
  async (ctx: M, input) =>
    configureScope(ctx, input, "its approval policy", (sql, actor, scope) => {
      if (!(APPROVAL_REQUIRES as readonly string[]).includes(input.require)) {
        throw new BoardError("invalid_input", "`require` is `none`, `agent-created` or `all`.");
      }
      const require = input.require as ApprovalRequire;
      sql.exec(
        `INSERT INTO approval_policies (scope, require, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (scope) DO UPDATE SET require = excluded.require, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        scope,
        require,
        actor.id,
        Date.now(),
      );
      appendEvent(sql, {
        type: "approval.configured",
        actor,
        channel: scope === "/" ? null : scope.replace(/\/$/, ""),
        payload: { scope, require },
      });
      return statusOf(sql, scope);
    }),
);

export const status = query(
  {
    description: "Show the approval policy that applies to a scope, and the scope of the policy it comes from.",
    input: object({ scope: ScopeField.optional() }),
    output: ApprovalStatus,
  },
  async (ctx: Q, input) => statusOf(ctx.sql, validateScope(input.scope ?? "/")),
);

export const approvalTools = router(
  { configure, status },
  {
    title: "Approvals",
    description:
      "Which tasks need a member's approval of their current revision before they're claimed. Approve with `tasks.approve`; revoke with `tasks.revokeApproval`.",
  },
);
