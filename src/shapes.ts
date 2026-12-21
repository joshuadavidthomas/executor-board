/**
 * What the board's tools take and return, as Effect Schemas. Imports only
 * `effect`, so the page can share them. Tasks, inbox, events, files and
 * sync have their own modules under shapes/.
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
  repository: opt(described(Schema.String, "For GitHub content: the repository, `owner/name`")),
  externalId: opt(described(Schema.String, "For GitHub content: its kind and GitHub id, such as `comment:123`")),
  url: opt(described(Schema.String, "For GitHub content: the original on GitHub")),
  trust: opt(
    described(
      Schema.String,
      "For GitHub content: `trusted`, `quarantined` (wakes no agent, can't become a task; see `tasks.promote`) or `denounced` (also withheld from profiles)",
    ),
  ),
  trustReason: opt(
    described(Schema.String, "Why: `collaborator`, `bot`, `vouched`, `policy-open`, `unknown`, `policy-quarantine` or `denounced`"),
  ),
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
  text: described(Schema.String, "Markdown; empty only on a message with files, a deleted one, or a withheld one"),
  labels: Schema.Record(Schema.String, Schema.String),
  reactions: Schema.Array(Schema.Struct({ emoji: Schema.String, by: Schema.Array(Schema.String) })),
  mentions: Schema.Array(ActorRef),
  blocks: Schema.Array(Schema.Unknown),
  files: Schema.Array(FileRef),
  noSync: opt(Schema.Boolean),
  syncError: opt(described(Schema.String, "Why this reply never reached GitHub, after the board gave up retrying")),
  revision: Schema.Finite,
  deleted: Schema.Boolean,
  deletedBy: opt(ActorRef),
  withheld: opt(
    described(
      Schema.Boolean,
      "GitHub content from an author the repository's Vouch list denounces: its text and blocks are withheld from profiles. Read it as yourself (without `as`) to see it.",
    ),
  ),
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
    "read, post, react, label, manage, sync, task.create, task.assign, task.claim, task.approve, all, or none",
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
  decidedBy: opt(
    Schema.Struct({
      scope: Schema.String,
      principal: Schema.String,
      permissions: Schema.Array(Schema.String),
    }),
  ),
});
