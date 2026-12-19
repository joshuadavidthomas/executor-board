import { array, boolean, json, number, object, record, string } from "apps";

export const ActorRef = object({
  id: string(),
  handle: string(),
  displayName: string().optional(),
});

export const Actor = object({
  id: string(),
  principal: string(),
  profile: string().optional(),
  handle: string(),
  displayName: string().optional(),
});

export const Message = object({
  id: string(),
  channel: string(),
  re: string().optional(),
  replyTo: string().optional(),
  by: ActorRef,
  text: string(),
  labels: record(string()),
  reactions: array(object({ emoji: string(), by: array(string()) })),
  mentions: array(ActorRef),
  blocks: array(json()),
  revision: number(),
  deleted: boolean(),
  cursor: string(),
  createdAt: string(),
  editedAt: string().optional(),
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
  needs: array(object({ id: string(), state: string() })),
  createdAt: string(),
  updatedAt: string(),
  message: Message,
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
