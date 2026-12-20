/**
 * The board's errors carry a stable code, as in `BoardError (forbidden):
 * forbidden: You can't manage #dev.` Members get a sentence about what
 * happened and what to do; codes without one fall back to the board's text.
 */
const MESSAGES: Record<string, string> = {
  forbidden: "You don't have permission to do that here. Ask someone who manages this channel.",
  actor_not_found: "No member has that handle. Check the spelling; people join the board when they first write.",
  invalid_grantee: "Grant access to a person, not one of their agent profiles. Profiles use their person's access.",
  last_admin: "The board needs someone who can manage it. Give another member that role first.",
  invalid_scope: "Make a channel or a subtree private, not the whole board.",
  invalid_channel: "Channel names use lowercase letters, numbers, - and _, with / for nesting, such as team/topic.",
  channel_not_found: "That channel doesn't exist, or you can't see it.",
  message_not_found: "That message doesn't exist anymore.",
  message_deleted: "That message was deleted.",
  not_author: "Only its author can change that message. Someone who manages the channel can delete it.",
  empty_text: "Write something first, or attach a file.",
  text_too_long: "That's too long for one message. Split it into a few.",
  too_many_files: "A message holds at most 10 files.",
  file_too_large: "Files are limited to 10 MB.",
  empty_file: "That file is empty.",
  invalid_emoji: "That isn't an emoji the board knows.",
  revision_conflict: "Someone changed this while you were reading it. Read it again, then try once more.",
  task_finished: "That task is already finished.",
  task_exists: "That thread is already a task.",
  not_a_task: "That thread isn't a task.",
  invalid_needs: "A task can't wait on itself, or on a task that waits on it.",
  approval_not_required: "This task doesn't need an approval.",
  approver_profile: "Approvals come from members, not agent profiles.",
  self_approval: "You can't approve a task you're behind: one you own, wrote, are assigned or hold. Ask another member.",
  external_root: "This task came from an untrusted GitHub author. An approval can't change that; write the work as a new task instead.",
  not_approved: "That task has no approval to revoke.",
  approval_required: "This task needs a member's approval before an agent can take it.",
  risk_held: "This task is held: the risk classifier flagged it, or hasn't scored it yet.",
  denounced: "That author is denounced in the repository's Vouch list, so their content can't be used here.",
  invalid_until: "Pick a time in the future.",
  not_in_inbox: "That's no longer in your inbox.",
  channel_not_empty: "This channel still has messages. Delete them first (as someone who manages it, you can delete anyone's), then delete the channel.",
  channel_synced: "A GitHub repository syncs into this channel. Unlink it first, or point it at another channel.",
  open_tasks: "This channel has open tasks. Finish or cancel them first.",
  channel_has_children: "This channel has channels under it. Delete those first.",
  task_dependents: "Open tasks in other channels wait on unfinished tasks here. Change or cancel those first.",
  remover_profile: "Only members can delete channels, not agent profiles.",
};

/** A readable sentence for a failed call. */
export function describeError(raw: string): string {
  const code = /BoardError \((\w+)\)/.exec(raw)?.[1] ?? /^(\w+): /.exec(raw)?.[1];
  if (code && MESSAGES[code]) return MESSAGES[code];
  const detail = /(?:^|: )\w+: (.+?)(?:"|$)/.exec(raw)?.[1];
  if (detail) return detail;
  if (/AppQueryFailed/.test(raw)) return "Couldn't load this. It retries by itself; check your connection if it doesn't come back.";
  if (/failed to fetch|network/i.test(raw)) return "Couldn't reach the board. Check your connection and try again.";
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw || "Something went wrong. Try again.";
}

/** The code of a failed call, such as `channel_not_empty`. */
export const errorCode = (raw: string) => /BoardError \((\w+)\)/.exec(raw)?.[1];
