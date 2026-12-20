/** What the sync tools return. */
import { Schema } from "effect";
import { described } from "../shapes.ts";

const opt = Schema.optionalKey;

export const VouchList = Schema.Struct({
  path: opt(described(Schema.String, "Where the list was found, `VOUCHED.td` or `.github/VOUCHED.td`; absent when there's none")),
  vouched: described(Schema.Finite, "Authors the list vouches for"),
  denounced: described(Schema.Finite, "Authors the list denounces"),
  fetchedAt: opt(described(Schema.String, "When the list was last read successfully")),
  checkedAt: opt(described(Schema.String, "When the board last tried")),
  error: opt(described(Schema.String, "Why the last try failed; the last good list stays in use")),
});

export const Webhook = Schema.Struct({
  registered: described(Schema.Boolean, "Whether the repository's webhook at GitHub is registered, so its activity reaches the board"),
  error: opt(described(Schema.String, "Why registering it last failed; the board tries again hourly")),
});

export const SyncLink = Schema.Struct({
  provider: Schema.String,
  repo: Schema.String,
  pulls: opt(described(Schema.String, "Channel pull requests sync with")),
  issues: opt(described(Schema.String, "Channel issues sync with")),
  sendReplies: described(Schema.Boolean, "Whether replies written on the board go back to GitHub"),
  trustPolicy: described(
    Schema.String,
    "Which inbound GitHub content is trusted: `vouch` (collaborators, bots and vouched authors), `open` (everyone) or `quarantine` (no one). Denounced authors never are.",
  ),
  vouch: VouchList,
  webhook: Webhook,
  createdAt: Schema.String,
});

export const SyncStatus = Schema.Struct({
  githubLinked: described(Schema.Boolean, "Whether a GitHub account is linked to the board for everyone"),
  links: Schema.Array(SyncLink),
});
export type SyncStatus = typeof SyncStatus.Type;

export const SyncCopies = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({ provider: Schema.String, repo: Schema.String, kind: Schema.String, number: Schema.Finite, url: opt(Schema.String) }),
  ),
  messageUrl: opt(described(Schema.String, "This message's own copy on GitHub")),
  delivery: opt(described(Schema.String, "For a reply going to GitHub: `pending`, `sending`, `done`, `failed` or `dropped`")),
  error: opt(Schema.String),
});
