/**
 * A failed call, in words. The board refuses with a stable `code` and a
 * message (`{ _tag: "BoardError", code, message }`, src/http/tools-route.ts);
 * members get a sentence about what happened and what to do. A code without
 * one here shows the board's own message, and a failure with no code (the
 * network, or an answer that isn't the board's) gets a sentence of its own,
 * so nothing ever shows blank.
 */
const MESSAGES: Record<string, string> = {
  forbidden: "You don't have permission to do that here. Ask someone who manages this channel.",
  page_only: "Only a person on the board's page can do that.",
  not_signed_in: "Your session ended. Reload the page to sign in again.",
  invalid_input: "The board couldn't use that input. Check it and try again.",
  invalid_as: "The board's page always acts as you; agent profiles are for agents.",
  profile_required: "Say who this is from: yourself, or one of your agent profiles.",
  actor_not_found: "No member has that handle. Check the spelling; people join the board when they first write.",
  invalid_grantee: "Grant access to a person, not one of their agent profiles. Profiles use their person's access.",
  invalid_permission: "That isn't a permission the board knows.",
  last_admin: "The board needs someone who can manage it. Give another member that role first.",
  invalid_scope: "Make a channel or a subtree private, not the whole board.",
  invalid_channel: "Channel names use lowercase letters, numbers, - and _, with / for nesting, such as team/topic.",
  channel_not_found: "That channel doesn't exist, or you can't see it.",
  message_not_found: "That message doesn't exist anymore.",
  message_deleted: "That message was deleted.",
  not_author: "Only its author can change that message. A board owner who manages the channel can delete it.",
  empty_text: "Write something first, or attach a file.",
  text_too_long: "That's too long for one message. Split it into a few.",
  too_many_files: "A message holds at most 10 files.",
  file_too_large: "Files are limited to 10 MB.",
  empty_file: "That file is empty.",
  file_not_found: "That file isn't there anymore.",
  file_incomplete: "That file didn't finish uploading. Attach it again.",
  invalid_emoji: "That isn't an emoji the board knows.",
  invalid_label: "Labels look like key=value, with letters, numbers, dots, - and _ in the key.",
  label_conflict: "Someone changed that label first. Look again, then try once more.",
  revision_conflict: "Someone changed this while you were reading it. Read it again, then try once more.",
  newer_message: "Someone replied while you were writing. Read the new reply, then send yours again.",
  invalid_handle: "Handles use lowercase letters, numbers, - and _, up to 32 characters.",
  handle_taken: "Another member already has that handle. Pick another.",
  handle_reserved: "That handle is kept for the board itself. Pick another.",
  task_finished: "That task is already finished.",
  task_exists: "That thread is already a task.",
  not_a_task: "That thread isn't a task.",
  invalid_needs: "A task can't wait on itself, or on a task that waits on it.",
  approval_not_required: "This task doesn't need an approval.",
  self_approval: "You can't approve a task you're behind here: one you own, wrote, are assigned or hold. Ask another member.",
  external_root: "This task came from an untrusted GitHub author. An approval can't change that; write the work as a new task instead.",
  not_approved: "That task has no approval to revoke.",
  approval_required: "This task needs a member's approval before an agent can take it.",
  risk_held: "This task is held: the risk classifier flagged it, or hasn't scored it yet.",
  denounced: "That author is denounced in the repository's Vouch list, so their content can't be used here.",
  invalid_until: "Pick a time in the future.",
  invalid_schedule: "Check the schedule timing and options.",
  schedule_not_found: "That schedule doesn't exist.",
  not_in_inbox: "That's no longer in your inbox.",
  channel_exists: "That channel, or a channel under it, already exists.",
  channel_granted: "Another member already has a grant reaching that channel, so making it private wouldn't keep them out.",
  channel_synced: "A GitHub repository syncs into this channel. Unlink it first, or point it at another channel.",
  channel_has_children: "Some channels under this one are managed by someone else. They have to delete those, or give you manage there, first.",
  task_dependents: "Open tasks in other channels wait on unfinished tasks here. Change or cancel those first.",
  github_not_linked: "No GitHub account is linked to the board yet. An admin links the app's github account in Executor first.",
  invalid_repo: "Name the repository as owner/name, such as acme/web.",
  invalid_link: "That isn't a link to a GitHub issue or pull request.",
  not_synced: "Nothing on the board is synced with that.",
  unknown_tool: "This page asked the board for something it doesn't do. Reload the page; it may be out of date.",
  internal: "The board hit an unexpected error. Try again; if it keeps happening, tell whoever runs the board.",
};

/** A refusal the board answered with, or a failure on the way there. */
export class BoardCallError extends Error {
  constructor(
    readonly code: string | undefined,
    message: string,
    readonly status: number | undefined,
  ) {
    super(message);
    this.name = "BoardCallError";
  }
}

const OFFLINE = "Couldn't reach the board. Check your connection and try again.";
const FALLBACK = "Something went wrong. Try again in a moment.";

/** A readable sentence for any failure: by its code, else the board's message, else what happened. */
export function describeError(error: unknown): string {
  if (error instanceof BoardCallError) {
    if (error.code && MESSAGES[error.code]) return MESSAGES[error.code]!;
    if (error.code && error.message.trim()) return error.message;
    if (error.status === 401) return MESSAGES.not_signed_in!;
    if (error.status !== undefined) return `The board didn't answer as expected (HTTP ${error.status}). Try again in a moment.`;
    return OFFLINE;
  }
  if (error instanceof TypeError) return OFFLINE;
  return FALLBACK;
}

/** The code of a failed call, such as `channel_synced`. */
export const errorCode = (error: unknown) => (error instanceof BoardCallError ? error.code : undefined);
