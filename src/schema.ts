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
