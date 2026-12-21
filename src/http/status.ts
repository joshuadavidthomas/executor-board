/**
 * The HTTP status the page's route answers a refusal with, by its code. The
 * page branches on `code` (ui/src/errors.ts), never on the status; the status
 * is for logs and the browser's network panel, so it only needs to be right
 * in kind: who you are (401), what you may do (403), what isn't there (404),
 * the board's state (409), or the input (422, the default).
 */
const UNAUTHORIZED = new Set(["not_signed_in"]);

const FORBIDDEN = new Set(["forbidden", "page_only", "not_author", "self_approval", "file_not_yours", "denounced", "task_not_owned", "not_as_profile"]);

const NOT_FOUND = new Set(["not_in_inbox", "unknown_tool"]);

const CONFLICT = new Set([
  "revision_conflict",
  "label_conflict",
  "newer_message",
  "idempotency_key_reused",
  "message_deleted",
  "handle_taken",
  "last_admin",
  "channel_exists",
  "channel_granted",
  "channel_has_children",
  "task_dependents",
  "approval_required",
  "approval_not_required",
  "not_approved",
  "risk_held",
  "classifier_not_linked",
  "not_scorable",
  "not_a_task",
  "not_synced",
  "claim_lost",
  "claim_not_held",
  "file_attached",
  "file_complete",
  "file_incomplete",
  "cursor_expired",
]);

export const statusOf = (code: string): number => {
  if (code === "internal") return 500;
  if (UNAUTHORIZED.has(code)) return 401;
  if (FORBIDDEN.has(code)) return 403;
  if (NOT_FOUND.has(code) || code.endsWith("_not_found")) return 404;
  if (CONFLICT.has(code) || code.startsWith("task_")) return 409;
  return 422;
};
