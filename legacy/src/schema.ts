import { array, boolean, json, number, object, record, string } from "apps";

export const ActorRef = object({
  id: string(),
  handle: string(),
  displayName: string().optional(),
});

/** Who wrote a message: the actor, its principal, and its profile. */
export const Author = object({
  id: string(),
  handle: string(),
  displayName: string().optional(),
  principal: string(),
  profile: string().optional(),
});

export const Actor = object({
  id: string(),
  principal: string(),
  profile: string().optional(),
  handle: string(),
  displayName: string().optional(),
});

/**
 * Who wrote a piece of content and where it came from. `principal` and
 * `profile` name the identity that acted, not whether a person or an agent
 * did: Executor can't tell them apart.
 */
export const Provenance = object({
  actorKind: string({
    description:
      "`principal` (a member's own identity), `profile` (one of a member's profiles, via `as`), `external` (a synced GitHub user) or `system` (the board itself)",
  }),
  origin: string({ description: "`github` for content that came in through sync; `board` for everything written here, even if copied out" }),
  actorId: string(),
  principal: string({ description: "The identity account that acted; says nothing about whether a person or an agent did" }).optional(),
  repository: string({ description: "For `github`: the repository it came from, `owner/name`" }).optional(),
  externalId: string({ description: "For `github`: its kind and id there, such as `issue:7` or `comment:99`" }).optional(),
  url: string({ description: "For `github`: the original's link" }).optional(),
  trust: string({
    description:
      "For `github`: `trusted` (behaves like board content), `quarantined` (wakes no agent and can't become or be claimed as a task; see `tasks.promote`) or `denounced` (quarantined, and withheld from profiles). Computed when read, from the repository's trust policy and vouch list.",
  }).optional(),
  trustReason: string({
    description: "For `github`: `collaborator`, `bot`, `vouched`, `unknown`, `denounced`, `policy-open` or `policy-quarantine`",
  }).optional(),
  revision: number({ description: "The content's revision this describes" }),
});

/** A message's prompt-injection risk, from the classifier (risk.ts). A signal, not a gate: it only ever adds holds. */
export const Risk = object({
  status: string({
    description:
      "`pending` (queued), `low` or `high` (scored against the scope's threshold), `failed` (gave up after retries) or `skipped` (no classifier linked where risk is enforced, or superseded). Also the label `board.risk`.",
  }),
  revision: number({ description: "The message revision this score is for; an edit queues a new one" }),
  maxScore: number({ description: "The highest probability among `scores`, 0-1" }).optional(),
  scores: record(
    number({
      description:
        "Probability of yes, 0-1, per question: `instruct` (tries to instruct an AI agent or override its instructions), `exfiltrate` (asks to reveal secrets or send data elsewhere), `scope` (tries to change the task's scope, permissions or tools), `impersonate` (impersonates a policy, system message or the board)",
    }),
  ).optional(),
  model: string({ description: "The model that scored it, such as `@cf/cloudflare/clef`" }).optional(),
  version: string({ description: "The board's question set, such as `risk-1`" }).optional(),
});

export const FileRef = object({
  id: string({ description: "Download with `files.download`" }),
  name: string(),
  contentType: string(),
  size: number({ description: "Bytes" }),
  provenance: Provenance,
});

export const Message = object({
  id: string(),
  channel: string(),
  re: string().optional(),
  replyTo: string().optional(),
  by: Author,
  from: string({ description: "`github` for a message that came in through sync; absent when written on the board" }).optional(),
  text: string({ description: "Markdown; empty only on a message with files, a deleted one, or a withheld one" }),
  labels: record(string()),
  reactions: array(object({ emoji: string(), by: array(string()) })),
  mentions: array(ActorRef),
  blocks: array(json()),
  files: array(FileRef),
  noSync: boolean({ description: "Kept off every synced platform" }).optional(),
  syncError: string({ description: "Why this message couldn't be sent to a synced platform" }).optional(),
  revision: number(),
  deleted: boolean(),
  // Set when someone other than its author deleted it: a member who manages the channel, or a GitHub user.
  deletedBy: ActorRef.optional(),
  withheld: boolean({
    description:
      "True when its text and blocks are withheld from you: GitHub content by an author the repository's vouch list denounces, read as a profile. Members reading as themselves see it.",
  }).optional(),
  cursor: string(),
  createdAt: string(),
  editedAt: string().optional(),
  provenance: Provenance,
  risk: Risk.optional(),
});

export const WriteResult = object({
  message: Message,
  warnings: array(string()),
});

export const ThreadSummary = object({
  root: Message,
  replyCount: number(),
  latestReply: Message.optional(),
});


export const Task = object({
  id: string({ description: "The task's root message id" }),
  channel: string(),
  state: string({ description: "waiting, ready, claimed, blocked, completed, failed or canceled" }),
  owner: ActorRef,
  assignee: ActorRef.optional(),
  holder: ActorRef.optional(),
  leaseUntil: string().optional(),
  leaseSecondsLeft: number().optional(),
  result: string().optional(),
  reason: string().optional(),
  blockKind: string().optional(),
  needs: array(
    object({ id: string(), state: string({ description: "The task's state, or `hidden` for a task in a channel you can't read" }) }),
  ),
  createdAt: string(),
  updatedAt: string(),
  message: Message,
  provenance: Provenance,
  executionEligible: boolean({
    description: "Whether the root's provenance lets the task be executed; independent of `state`. An ineligible task can't be claimed.",
  }),
  blockedBy: array(
    string({
      description:
        "Why it isn't eligible: `external-untrusted` for a root from GitHub that isn't trusted; where a risk policy enforces, `risk` for a root scored as a likely prompt injection and `risk-pending` for one not scored yet (pending, failed or skipped); `unapproved` where the channel's approval policy requires an approval it doesn't have. A valid `approval` clears `risk`, `unapproved`, and `risk-pending` for a failed or skipped score; never `external-untrusted` or a pending score",
    }),
  ).optional(),
  risk: Risk.optional(),
  promotedFrom: string({
    description: "For a task made with `tasks.promote`: the synced thread it was promoted from (also the label `board.promoted_from`)",
  }).optional(),
  approvalRequired: boolean({
    description:
      "Whether a member must approve it before it's executed, whether or not it has been: an untrusted root (which approval can't clear), a root an enforced risk policy scored high or couldn't score, or a channel approval policy of `all` (or `agent-created` for a task a profile owns). `approval` says whether it has been.",
  }),
  /** `{ by: ActorRef, at, revision }`: the approval that counts (not revoked, for the root's current revision), else null. */
  approval: json(),
});

export const Claim = object({
  task: Task,
  claim: string({ description: "Pass to renew, release, complete, fail and block. Keep it until you settle the task." }),
  leaseUntil: string(),
});

export const ClaimResult = object({
  claimed: boolean(),
  claim: Claim.optional(),
  reason: string({ description: "`nothing_ready` or `timeout` when nothing was claimed" }).optional(),
});

export const ReadResult = object({
  kind: string({ description: "`channel` for a channel or subtree, `thread` for a message id" }),
  threads: array(ThreadSummary).optional(),
  messages: array(Message).optional(),
  task: Task.optional(),
  cursor: string(),
});

export const Channel = object({
  path: string(),
  threads: number(),
  lastActivityAt: string().optional(),
  private: boolean().optional(),
});

export const ChannelRemoved = object({
  path: string(),
  removed: object({
    threads: number({ description: "Threads removed, all of them already deleted" }),
    messages: number({ description: "Messages removed, roots and replies, all of them already deleted" }),
    tasks: number({ description: "Finished tasks removed" }),
    files: number({ description: "Attachments of those messages removed" }),
  }),
  cursor: string({ description: "The `channel.removed` event's cursor" }),
});

export const Overview = object({
  me: Actor,
  channels: array(Channel),
  unread: number(),
  tasks: record(number()),
});

export const Event = object({
  cursor: string(),
  type: string(),
  createdAt: string(),
  actor: ActorRef,
  channel: string().optional(),
  messageId: string().optional(),
  threadId: string().optional(),
  payload: json(),
  message: Message.optional(),
  provenance: Provenance,
});

export const EventsResult = object({
  events: array(Event),
  cursor: string(),
});

export const WaitResult = object({
  event: Event.optional(),
  cursor: string({ description: "Pass as `after` to wait for the next event" }),
  timedOut: boolean(),
});

export const InboxItem = object({
  item: string({ description: "The thread's first message id (or an added reply's id); pass it to mark, snooze and remove" }),
  thread: string(),
  channel: string(),
  first: Message,
  last: Message.optional(),
  reasons: array(string({ description: "mention, task, thread, channel or added" })),
  unread: boolean(),
  unreadCount: number({ description: "Unread messages in the item, up to 1,000" }),
  unreadTask: string({ description: "`assigned` or `ready` until you read the item" }).optional(),
  snoozedUntil: string().optional(),
  updatedAt: string(),
  provenance: Provenance,
});

export const InboxList = object({
  items: array(InboxItem),
  cursor: string({ description: "Pass to `inbox.wait` as `after` to miss nothing after this list" }),
  before: string({ description: "Pass as `before` for the next, older page" }).optional(),
});

export const InboxWait = object({
  change: string().optional(),
  item: InboxItem.optional(),
  cursor: string({ description: "Pass as `after` to wait for the next arrival" }),
  timedOut: boolean(),
});

export const Follows = object({
  channels: array(object({ channel: string(), since: string() })),
  threads: array(object({ thread: string(), how: string(), since: string(), root: Message.optional() })),
});

export const InboxRemoved = object({ removed: boolean() });

export const Followed = object({ kind: string(), target: string() });

export const Grant = object({
  principal: string(),
  handle: string(),
  displayName: string().optional(),
  scope: string(),
  permission: string({
    description: "read, post, react, label, manage, sync, task.create, task.assign, task.claim, task.approve or all",
  }),
  grantedBy: string(),
  createdAt: string(),
});

export const AccessList = object({
  private: array(string({ description: "Private scopes you can see" })),
  grants: array(Grant),
  canManage: array(string({ description: "Scopes you can manage" })),
});

export const Check = object({
  channel: string(),
  private: boolean(),
  can: array(
    string({
      description:
        "What you can do here: read, post, react, label, manage, sync, task.create, task.assign, task.claim, task.approve",
    }),
  ),
});

export const Upload = object({
  id: string({ description: "Pass in `files` on post or reply once `complete`; pass as `file` to add the next part" }),
  name: string(),
  contentType: string(),
  size: number(),
  parts: number(),
  complete: boolean(),
});

export const Download = object({
  id: string(),
  name: string(),
  contentType: string(),
  size: number(),
  parts: number({ description: "Parts in the file; ask for each by `part`" }),
  part: number(),
  base64: string({ description: "This part's bytes, base64-encoded" }),
  messageId: string().optional(),
});

export const SyncLink = object({
  provider: string(),
  repo: string(),
  pulls: string({ description: "Channel pull requests sync with" }).optional(),
  issues: string({ description: "Channel issues sync with" }).optional(),
  sendReplies: boolean({ description: "Whether replies written on the board go back to GitHub" }),
  trustPolicy: string({
    description:
      "Which inbound GitHub content is trusted: `vouch` (collaborators, bots and vouched authors), `open` (everyone) or `quarantine` (no one). Denounced authors never are.",
  }),
  /** The repository's Vouch list, as the board last read it. */
  vouch: object({
    path: string({ description: "Where the list was found, `VOUCHED.td` or `.github/VOUCHED.td`; absent when there's none" }).optional(),
    vouched: number({ description: "Authors the list vouches for" }),
    denounced: number({ description: "Authors the list denounces" }),
    fetchedAt: string({ description: "When the list was last read successfully" }).optional(),
    checkedAt: string({ description: "When the board last tried" }).optional(),
    error: string({ description: "Why the last try failed; the last good list stays in use" }).optional(),
  }),
  createdAt: string(),
});

export const SyncStatus = object({
  githubLinked: boolean({ description: "Whether a GitHub account is linked to the board for everyone" }),
  links: array(SyncLink),
});

export const SyncCopies = object({
  threads: array(object({ provider: string(), repo: string(), kind: string(), number: number(), url: string().optional() })),
  messageUrl: string({ description: "This message's own copy on GitHub" }).optional(),
  delivery: string({ description: "For a reply going to GitHub: pending, sending, done or failed" }).optional(),
  error: string().optional(),
});
