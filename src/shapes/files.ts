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

export const ChannelRemoved = Schema.Struct({
  path: Schema.String,
  removed: Schema.Struct({
    threads: described(Schema.Finite, "Threads removed, all of them already deleted"),
    messages: described(Schema.Finite, "Messages removed, roots and replies, all of them already deleted"),
    tasks: described(Schema.Finite, "Finished tasks removed"),
    files: described(Schema.Finite, "Attachments of those messages removed"),
  }),
  cursor: described(Schema.String, "The `channel.removed` event's cursor"),
});
