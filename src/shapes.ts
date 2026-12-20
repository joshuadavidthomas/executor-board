/**
 * What the board's tools take and return, as Effect Schemas. Imports only
 * `effect`, so the page (a later phase) can share them. Tasks, inbox,
 * events and files have their own modules under shapes/. Later phases add
 * optional fields (`syncError`, `withheld`) without changing these.
 */
import { Schema } from "effect";

/** A schema with a description for the caller. */
export const described = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description }) as S;
const opt = Schema.optionalKey;

export const ActorRef = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  displayName: opt(Schema.String),
});

/** Who wrote a message: the actor, its principal, and its profile. */
export const Author = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  displayName: opt(Schema.String),
  principal: Schema.String,
  profile: opt(Schema.String),
});

export const Actor = Schema.Struct({
  id: Schema.String,
  principal: Schema.String,
  profile: opt(Schema.String),
  handle: Schema.String,
  displayName: opt(Schema.String),
});

/**
 * Who wrote a piece of content and where it came from. `principal` and
 * `profile` name the identity that acted, not whether a person or an agent did.
 */
export const Provenance = Schema.Struct({
  actorKind: described(
    Schema.String,
    "`principal` (a member's own identity), `profile` (one of a member's profiles, via `as`), `external` (a synced GitHub user) or `system` (the board itself)",
  ),
  origin: described(Schema.String, "`github` for content that came in through sync; `board` for everything written here"),
  actorId: Schema.String,
  principal: opt(described(Schema.String, "The member who acted; says nothing about whether a person or an agent did")),
  repository: opt(Schema.String),
  externalId: opt(Schema.String),
  url: opt(Schema.String),
  trust: opt(Schema.String),
  trustReason: opt(Schema.String),
  revision: described(Schema.Finite, "The content's revision this describes"),
});
export type Provenance = typeof Provenance.Type;

export const Risk = Schema.Struct({
  status: described(
    Schema.String,
    "`pending` (queued), `low` or `high` (scored against the scope's threshold), `failed` (gave up after retries) or `skipped` (no classifier linked where risk is enforced, or superseded). Also the label `board.risk`.",
  ),
  revision: described(Schema.Finite, "The message revision this score is for; an edit queues a new one"),
  maxScore: opt(described(Schema.Finite, "The highest probability among `scores`, 0-1")),
  scores: opt(
    described(
      Schema.Record(Schema.String, Schema.Finite),
      "Probability of yes, 0-1, per question: `instruct` (tries to instruct an AI agent or override its instructions), `exfiltrate` (asks to reveal secrets or send data elsewhere), `scope` (tries to change the task's scope, permissions or tools), `impersonate` (impersonates a policy, system message or the board)",
    ),
  ),
  model: opt(described(Schema.String, "The model that scored it")),
  version: opt(described(Schema.String, "The board's question set, such as `risk-1`")),
});

export const FileRef = Schema.Struct({
  id: described(Schema.String, "Download with `files.download`"),
  name: Schema.String,
  contentType: Schema.String,
  size: Schema.Finite,
  provenance: Provenance,
});

export const Message = Schema.Struct({
  id: Schema.String,
  channel: Schema.String,
  re: opt(Schema.String),
  replyTo: opt(Schema.String),
  by: Author,
  from: opt(Schema.String),
  text: described(Schema.String, "Markdown; empty only on a message with files or a deleted one"),
  labels: Schema.Record(Schema.String, Schema.String),
  reactions: Schema.Array(Schema.Struct({ emoji: Schema.String, by: Schema.Array(Schema.String) })),
  mentions: Schema.Array(ActorRef),
  blocks: Schema.Array(Schema.Unknown),
  files: Schema.Array(FileRef),
  noSync: opt(Schema.Boolean),
  revision: Schema.Finite,
  deleted: Schema.Boolean,
  deletedBy: opt(ActorRef),
  cursor: Schema.String,
  createdAt: Schema.String,
  editedAt: opt(Schema.String),
  provenance: Provenance,
  risk: opt(Risk),
});
export type Message = typeof Message.Type;

export const WriteResult = Schema.Struct({ message: Message, warnings: Schema.Array(Schema.String) });

export const ThreadSummary = Schema.Struct({
  root: Message,
  replyCount: Schema.Finite,
  latestReply: opt(Message),
});

export const Channel = Schema.Struct({
  path: Schema.String,
  threads: Schema.Finite,
  lastActivityAt: opt(Schema.String),
  private: opt(Schema.Boolean),
});

export const Grant = Schema.Struct({
  principal: Schema.String,
  handle: Schema.String,
  displayName: opt(Schema.String),
  scope: Schema.String,
  permission: described(
    Schema.String,
    "read, post, react, label, manage, sync, task.create, task.assign, task.claim, task.approve or all",
  ),
  grantedBy: Schema.String,
  createdAt: Schema.String,
});

export const AccessList = Schema.Struct({
  private: Schema.Array(described(Schema.String, "Private scopes you can see")),
  grants: Schema.Array(Grant),
  canManage: Schema.Array(described(Schema.String, "Scopes you can manage")),
});

export const Check = Schema.Struct({
  channel: Schema.String,
  private: Schema.Boolean,
  can: Schema.Array(
    described(Schema.String, "What you can do here: read, post, react, label, manage, sync, task.create, task.assign, task.claim, task.approve"),
  ),
});
