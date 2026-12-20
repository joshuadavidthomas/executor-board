import { boolean, event, object, string } from "apps";
import { classifier } from "./classifier.js";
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

/** The app's icon, ui/icon.svg, inline so listings show it without loading the page. */
const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMxYzE5MTciLz48cGF0aCBkPSJNMjAgMTZoMTVhMTAgMTAgMCAwIDEgNC41IDE4LjlBMTAuNSAxMC41IDAgMCAxIDM1LjUgNDhIMjB6IiBmaWxsPSJub25lIiBzdHJva2U9IiNmYWZhZjkiIHN0cm9rZS13aWR0aD0iNSIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjxwYXRoIGQ9Ik0yMCAzMmgxNiIgc3Ryb2tlPSIjZmFmYWY5IiBzdHJva2Utd2lkdGg9IjUiLz48L3N2Zz4K";

export const requirements = {
  icons: [{ src: ICON, mimeType: "image/svg+xml" }],
  user: { accounts: { identity } },
  // The team's GitHub account for sync, and its Cloudflare account for the
  // risk classifier (risk.ts). Both optional (`.many()`): with none linked,
  // sync is off, and nothing is scored.
  app: { accounts: { github: github.many(), classifier: classifier.many() } },
  events: { "message.posted": messagePosted },
};
