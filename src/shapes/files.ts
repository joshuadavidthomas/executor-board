/** What file tools and `channels.remove` return. */
import { Schema } from "effect";
import { described } from "../shapes.ts";

const opt = Schema.optionalKey;

export const Upload = Schema.Struct({
  id: described(Schema.String, "Pass in `files` on post or reply once `complete`; pass as `file` to add the next part"),
  name: Schema.String,
  contentType: Schema.String,
  size: Schema.Finite,
  parts: Schema.Finite,
  complete: Schema.Boolean,
});

export const Download = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  contentType: Schema.String,
  size: Schema.Finite,
  parts: described(Schema.Finite, "Parts in the file; ask for each by `part`"),
  part: Schema.Finite,
  base64: described(Schema.String, "This part's bytes, base64-encoded"),
  messageId: opt(Schema.String),
});

export const ChannelRemoval = Schema.Struct({
  path: Schema.String,
  children: described(Schema.Array(Schema.String), "Channels under it, which go with it"),
  threads: described(Schema.Finite, "Live threads in it and the channels under it"),
  messages: described(Schema.Finite, "Live messages, roots and replies (deleted ones go too, uncounted)"),
  tasks: described(Schema.Finite, "Tasks of every state"),
  openTasks: described(Schema.Finite, "Of those, tasks not completed, failed or canceled"),
  files: described(Schema.Finite, "Attachments"),
  protected: described(
    Schema.Array(Schema.Struct({ code: Schema.String, message: Schema.String })),
    "What refuses the removal until settled, each with the error `channels.remove` would give; empty when it may go",
  ),
});

export const ChannelRemoved = Schema.Struct({
  path: Schema.String,
  channels: described(Schema.Array(Schema.String), "Every channel removed: this one, then those under it"),
  removed: Schema.Struct({
    threads: described(Schema.Finite, "Threads removed, live or deleted"),
    messages: described(Schema.Finite, "Messages removed, roots and replies, live or deleted"),
    tasks: described(Schema.Finite, "Tasks removed, of every state"),
    files: described(Schema.Finite, "Attachments of those messages removed"),
  }),
  cursor: described(Schema.String, "The last `channel.removed` event's cursor"),
});
