import { array, type Infer, type Schema } from "apps";
import { createAppClient, mutationReference, queryReference, type OperationReference } from "apps/client";
import { useAppQuery } from "apps/react";
import { useEffect, useSyncExternalStore } from "react";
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
  overview: queryReference<typeof T.overview>("overview"),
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
  overview: S.Overview,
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

// Live queries.
//
// Each live query is its own server stream, and the framework closes it when
// the last component using it unmounts. Two things keep navigation fast:
// - the last value of every query is kept, so a page you come back to renders
//   at once while its stream reconnects;
// - the queries of the last few pages stay subscribed in the background (see
//   `WarmQueries`), and `prefetch` opens a page's queries before you arrive.

export type Spec<Input = unknown, Output = unknown> = {
  key: string;
  reference: OperationReference<Input, Output, "query">;
  input: Input;
  output: Schema<Output, boolean>;
};

function spec<Input, Output>(
  name: string,
  reference: OperationReference<Input, Output, "query">,
  input: Input,
  output: Schema<Output, boolean>,
): Spec<Input, Output> {
  return { key: `${name}:${JSON.stringify(input)}`, reference, input, output };
}

export type InboxFilter = "all" | "unread" | "snoozed";

/** Every query the UI runs, so pages and prefetching agree on inputs. */
export const live = {
  overview: () => spec("overview", q.overview, {}, schemas.overview),
  follows: () => spec("follows", q.follows, {}, schemas.follows),
  inbox: (filter: InboxFilter) =>
    spec("inbox", q.inbox, filter === "unread" ? { unread: true } : filter === "snoozed" ? { snoozed: true } : {}, schemas.inbox),
  channel: (channel: string) => spec("read", q.read, { target: channel, limit: 50 }, schemas.read),
  thread: (id: string) => spec("read", q.read, { target: id }, schemas.read),
  openTasks: () => spec("tasks", q.tasks, { state: "open" }, schemas.tasks),
  doneTasks: () => spec("tasks", q.tasks, { state: "completed|failed|canceled" }, schemas.tasks),
};

/** The queries a page needs. */
function pageQueries(to: string): Spec[] {
  if (to.startsWith("/c/")) return [live.channel(decodeURIComponent(to.slice(3))), live.follows()] as Spec[];
  if (to.startsWith("/t/")) return [live.thread(to.slice(3)), live.follows()] as Spec[];
  if (to === "/tasks") return [live.openTasks(), live.doneTasks()] as Spec[];
  return [live.inbox("all")] as Spec[];
}

type QueryAtom = ReturnType<typeof client.queryAtom<unknown, unknown>>;
const atoms = new Map<string, QueryAtom>();
const lastValue = new Map<string, unknown>();

function atomFor(s: Spec): QueryAtom {
  let atom = atoms.get(s.key);
  if (!atom) {
    atom = client.queryAtom(s.reference, s.input as never, s.output as never) as QueryAtom;
    atoms.set(s.key, atom);
  }
  return atom;
}

// Recently used queries, newest last, kept subscribed by <WarmQueries />.
const WARM_LIMIT = 12;
let warm: Spec[] = [];
const warmListeners = new Set<() => void>();

function keepWarm(specs: Spec[]) {
  const keys = new Set(specs.map((s) => s.key));
  const next = [...warm.filter((s) => !keys.has(s.key)), ...specs].slice(-WARM_LIMIT);
  if (next.length === warm.length && next.every((s, i) => s.key === warm[i]!.key)) return;
  warm = next;
  warmListeners.forEach((l) => l());
}

export function useWarmQueries(): Spec[] {
  return useSyncExternalStore(
    (l) => {
      warmListeners.add(l);
      return () => warmListeners.delete(l);
    },
    () => warm,
  );
}

/** Hold one query open without rendering anything. */
export function useHold(s: Spec) {
  const result = useAppQuery(atomFor(s));
  if (result.data !== undefined) lastValue.set(s.key, result.data);
}

/** Open a page's queries ahead of navigating to it. */
export function prefetch(to: string) {
  keepWarm(pageQueries(to));
}

/**
 * A thread's first message from any list already on screen (a channel or the
 * inbox), so a thread page can show it while its own query loads.
 */
export function peekRoot(id: string): Message | undefined {
  for (const value of lastValue.values()) {
    const v = value as { threads?: ThreadSummary[]; items?: InboxItem[] } | undefined;
    const fromChannel = v?.threads?.find((t) => t.root.id === id)?.root;
    if (fromChannel) return fromChannel;
    const fromInbox = v?.items?.find((i) => i.thread === id)?.first;
    if (fromInbox) return fromInbox;
  }
  return undefined;
}

/**
 * Click handlers for a link to `to`. A press (or a mouse resting on it)
 * opens the page's queries early, so the page often has data on arrival.
 */
export function linkProps(to: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    onClick: () => navigate(to),
    onPointerDown: () => prefetch(to),
    onPointerEnter: (e: { pointerType: string }) => {
      if (e.pointerType === "mouse") timer = setTimeout(() => prefetch(to), 120);
    },
    onPointerLeave: () => clearTimeout(timer),
  };
}

export function useLive<Input, Output>(s: Spec<Input, Output>) {
  const result = useAppQuery(atomFor(s as Spec) as never) as { data: Output | undefined; pending: boolean; error: string | undefined };
  if (result.data !== undefined) lastValue.set(s.key, result.data);
  useEffect(() => keepWarm([s as Spec]), [s.key]);
  const data = result.data ?? (lastValue.get(s.key) as Output | undefined);
  return { data, pending: data === undefined && result.pending, error: data === undefined ? result.error : undefined };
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
  prefetch(to);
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
