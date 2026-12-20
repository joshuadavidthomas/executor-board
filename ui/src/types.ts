/** What the board's tools return, as the page uses it. Types only: from the server's shapes. */
import type * as S from "../../src/shapes.ts";
import type * as I from "../../src/shapes/inbox.ts";
import type * as K from "../../src/shapes/tasks.ts";

/** Fields GitHub sync adds to a message (phase 5); absent until then. */
type SyncFields = { readonly withheld?: boolean; readonly syncError?: string };

export type Message = S.Message & SyncFields;
export type FileRef = Message["files"][number];
export type Actor = typeof S.Actor.Type;
export type ThreadSummary = Omit<typeof S.ThreadSummary.Type, "root" | "latestReply"> & {
  readonly root: Message;
  readonly latestReply?: Message;
};
export type InboxItem = Omit<I.InboxItem, "first" | "last"> & { readonly first: Message; readonly last?: Message };
export type Task = Omit<K.Task, "message"> & { readonly message: Message };
