/** What inbox and follow tools return. */
import { Schema } from "effect";
import { described, Message, Provenance } from "../shapes.ts";

const opt = Schema.optionalKey;

export const InboxItem = Schema.Struct({
  item: described(Schema.String, "The thread's first message id (or an added reply's id); pass it to mark, snooze and remove"),
  thread: Schema.String,
  channel: Schema.String,
  first: Message,
  last: opt(Message),
  reasons: Schema.Array(described(Schema.String, "mention, task, thread, channel or added")),
  unread: Schema.Boolean,
  unreadCount: described(Schema.Finite, "Unread messages in the item, up to 1,000"),
  unreadTask: opt(described(Schema.String, "`assigned` or `ready` until you read the item")),
  snoozedUntil: opt(Schema.String),
  updatedAt: Schema.String,
  provenance: Provenance,
});
export type InboxItem = typeof InboxItem.Type;

export const InboxList = Schema.Struct({
  items: Schema.Array(InboxItem),
  cursor: described(Schema.String, "Pass to `inbox.wait` as `after` to miss nothing after this list"),
  before: opt(described(Schema.String, "Pass as `before` for the next, older page")),
});

export const InboxWait = Schema.Struct({
  change: opt(Schema.String),
  item: opt(InboxItem),
  cursor: described(Schema.String, "Pass as `after` to wait for the next arrival"),
  timedOut: Schema.Boolean,
});

export const Follows = Schema.Struct({
  channels: Schema.Array(Schema.Struct({ channel: Schema.String, since: Schema.String })),
  threads: Schema.Array(Schema.Struct({ thread: Schema.String, how: Schema.String, since: Schema.String, root: opt(Message) })),
});

export const InboxRemoved = Schema.Struct({ removed: Schema.Boolean });

export const Followed = Schema.Struct({ kind: Schema.String, target: Schema.String });
