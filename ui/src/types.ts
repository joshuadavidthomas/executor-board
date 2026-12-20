/** What the board's tools return, as the page uses it. Types only: from the server's shapes. */
import type * as S from "../../src/shapes.ts";
import type * as I from "../../src/shapes/inbox.ts";
import type * as Y from "../../src/shapes/sync.ts";
import type * as K from "../../src/shapes/tasks.ts";

export type Message = S.Message;
export type FileRef = Message["files"][number];
export type Actor = typeof S.Actor.Type;
export type ThreadSummary = Omit<typeof S.ThreadSummary.Type, "root" | "latestReply"> & {
  readonly root: Message;
  readonly latestReply?: Message;
};
export type InboxItem = Omit<I.InboxItem, "first" | "last"> & { readonly first: Message; readonly last?: Message };
export type Task = Omit<K.Task, "message"> & { readonly message: Message };
export type SyncLink = Y.SyncStatus["links"][number];
