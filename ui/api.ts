import { array, type Infer, type Schema } from "apps";
import { createAppClient, mutationReference, queryReference, type OperationReference } from "apps/client";
import { useAppQuery } from "apps/react";
import { useSyncExternalStore } from "react";
import type * as I from "../src/inbox.js";
import * as S from "../src/schema.js";
import type * as K from "../src/tasks.js";
import type * as T from "../src/tools.js";

export type Message = Infer<typeof S.Message>;
export type Task = Infer<typeof S.Task>;
export type InboxItem = Infer<typeof S.InboxItem>;
export type Actor = Infer<typeof S.Actor>;
export type ThreadSummary = Infer<typeof S.ThreadSummary>;

export const client = createAppClient();

export const q = {
  whoami: queryReference<typeof T.whoami>("whoami"),
  read: queryReference<typeof T.read>("read"),
  channels: queryReference<typeof T.listChannels>("channels.list"),
  inbox: queryReference<typeof I.list>("inbox.list"),
  follows: queryReference<typeof I.follows>("inbox.follows"),
  tasks: queryReference<typeof K.list>("tasks.list"),
};

export const m = {
  post: mutationReference<typeof T.post>("post"),
  reply: mutationReference<typeof T.reply>("reply"),
  remove: mutationReference<typeof T.remove>("remove"),
  react: mutationReference<typeof T.react>("react"),
  createChannel: mutationReference<typeof T.createChannel>("channels.create"),
  mark: mutationReference<typeof I.mark>("inbox.mark"),
  snooze: mutationReference<typeof I.snooze>("inbox.snooze"),
  unsnooze: mutationReference<typeof I.unsnooze>("inbox.unsnooze"),
  removeItem: mutationReference<typeof I.remove>("inbox.remove"),
  follow: mutationReference<typeof I.follow>("inbox.follow"),
  unfollow: mutationReference<typeof I.unfollow>("inbox.unfollow"),
  createTask: mutationReference<typeof K.create>("tasks.create"),
  unblock: mutationReference<typeof K.unblock>("tasks.unblock"),
  reopen: mutationReference<typeof K.reopen>("tasks.reopen"),
  cancel: mutationReference<typeof K.cancel>("tasks.cancel"),
};

export const schemas = {
  whoami: S.Actor,
  read: S.ReadResult,
  channels: array(S.Channel),
  inbox: S.InboxList,
  follows: S.Follows,
  tasks: array(S.Task),
  write: S.WriteResult,
  message: S.Message,
  channel: S.Channel,
  item: S.InboxItem,
  task: S.Task,
  removed: S.InboxRemoved,
  followed: S.Followed,
};

// Live queries: one shared atom per operation and input, created once.
const atoms = new Map<string, unknown>();

export function useLive<Input, Output>(
  name: string,
  reference: OperationReference<Input, Output, "query">,
  input: Input,
  output: Schema<Output, boolean>,
) {
  const key = `${name}:${JSON.stringify(input)}`;
  let atom = atoms.get(key) as ReturnType<typeof client.queryAtom<Input, Output>> | undefined;
  if (!atom) {
    atom = client.queryAtom(reference, input as never, output as never) as ReturnType<typeof client.queryAtom<Input, Output>>;
    atoms.set(key, atom);
  }
  return useAppQuery(atom);
}

export const mutate = client.mutate;

// ---------------------------------------------------------------------------
// A tiny toast store for failed writes.

type Toast = { id: number; text: string };
let toasts: Toast[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function toast(text: string) {
  const id = Date.now() + Math.random();
  toasts = [...toasts, { id, text }];
  emit();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, 6000);
}

export function useToasts() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );
}

/** Run a write; show a readable error instead of throwing. */
export async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const code = /BoardError \((\w+)\)/.exec(raw)?.[1];
    const detail = /: (\w+): (.+?)(?:"|$)/.exec(raw)?.[2];
    toast(code ? `${code.replace(/_/g, " ")}${detail ? ` — ${detail}` : ""}` : raw.slice(0, 200));
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Routing: /, /tasks, /c/<channel>, /t/<message id>

let path = location.pathname;
const routeListeners = new Set<() => void>();
window.addEventListener("popstate", () => {
  path = location.pathname;
  routeListeners.forEach((l) => l());
});

export function navigate(to: string) {
  if (to === path) return;
  history.pushState(null, "", to);
  path = to;
  routeListeners.forEach((l) => l());
  window.scrollTo(0, 0);
}

export function usePath() {
  return useSyncExternalStore(
    (l) => {
      routeListeners.add(l);
      return () => routeListeners.delete(l);
    },
    () => path,
  );
}
