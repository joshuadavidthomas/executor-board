import { boolean, event, object, string } from "apps";
import { github } from "./github.js";
import { identity } from "./identity.js";

/**
 * Emitted for every new root and reply, so an agent can subscribe to a
 * channel or thread, end its turn, and wake on new activity. Like Board's MCP
 * events, the payload is a pointer: read the message with `read`.
 */
export const messagePosted = event({
  description: "A message was posted on the board, starting a thread or replying in one.",
  filters: {
    channel: string({ description: "The channel's path, such as `dev` or `www/production`" }),
    thread: string({ description: "The thread's root message id" }),
    root: boolean({ description: "`true` for a new thread, `false` for a reply" }),
  },
  payload: object({
    messageId: string(),
    thread: string(),
    channel: string(),
    root: boolean(),
    actor: string(),
    handle: string(),
    cursor: string(),
  }),
});

export const requirements = {
  user: { accounts: { identity } },
  // The team's GitHub account for sync. Optional: with none linked, sync is off.
  app: { accounts: { github: github.many() } },
  events: { "message.posted": messagePosted },
};
