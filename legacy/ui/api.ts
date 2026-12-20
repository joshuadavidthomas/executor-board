import { array, type Infer, type Schema } from "apps";
import { createAppClient, mutationReference, queryReference, type OperationReference } from "apps/client";
import { useAppQuery } from "apps/react";
import { QueryClient, queryOptions, useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { describeError } from "./errors.js";
import type * as A from "../src/access-tools.js";
import type * as C from "../src/channel-remove.js";
import type * as F from "../src/files.js";
import type * as I from "../src/inbox.js";
import type * as Y from "../src/sync.js";
import * as S from "../src/schema.js";
import type * as K from "../src/tasks.js";
import type * as T from "../src/tools.js";

export type Message = Infer<typeof S.Message>;
export type Task = Infer<typeof S.Task>;
/** A task's valid approval, as `S.Task` reports it in `approval` (JSON, or null). */
export type Approval = { by: { id: string; handle: string; displayName?: string }; at: string; revision: number };
export const approvalOf = (task: Task) => task.approval as Approval | null;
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
  access: queryReference<typeof A.list>("access.list"),
  check: queryReference<typeof A.check>("access.check"),
  download: queryReference<typeof F.download>("files.download"),
  sync: queryReference<typeof Y.list>("sync.list"),
};

export const m = {
  post: mutationReference<typeof T.post>("post"),
  reply: mutationReference<typeof T.reply>("reply"),
  remove: mutationReference<typeof T.remove>("remove"),
  react: mutationReference<typeof T.react>("react"),
  createChannel: mutationReference<typeof T.createChannel>("channels.create"),
  removeChannel: mutationReference<typeof C.removeChannel>("channels.remove"),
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
  approve: mutationReference<typeof K.approve>("tasks.approve"),
  revokeApproval: mutationReference<typeof K.revokeApproval>("tasks.revokeApproval"),
  grant: mutationReference<typeof A.grant>("access.grant"),
  revoke: mutationReference<typeof A.revoke>("access.revoke"),
  setPrivate: mutationReference<typeof A.setPrivate>("access.setPrivate"),
  upload: mutationReference<typeof F.upload>("files.upload"),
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
  channelRemoved: S.ChannelRemoved,
  item: S.InboxItem,
  task: S.Task,
  removed: S.InboxRemoved,
  followed: S.Followed,
  access: S.AccessList,
  check: S.Check,
  sync: S.SyncStatus,
};

// Live queries, cached by TanStack Query.
//
// TanStack Query owns the cache: a page you come back to renders from it at
// once, and the router prefetches a page's queries on hover or touch. The
// framework's live stream (one per query, open while a page shows it) pushes
// each new server value into that cache, so what you see stays current.

export type LiveSpec<Input, Output> = {
  name: string;
  reference: OperationReference<Input, Output, "query">;
  input: Input;
  output: Schema<Output, boolean>;
};

function spec<Input, Output>(
  name: string,
  reference: OperationReference<Input, Output, "query">,
  input: Input,
  output: Schema<Output, boolean>,
): LiveSpec<Input, Output> {
  return { name, reference, input, output };
}

export type InboxFilter = "all" | "unread" | "snoozed";

/** Every query the UI runs, so pages and the router's loaders agree on inputs. */
export const live = {
  overview: () => spec("overview", q.overview, {}, schemas.overview),
  follows: () => spec("follows", q.follows, {}, schemas.follows),
  inbox: (filter: InboxFilter) =>
    spec("inbox", q.inbox, filter === "unread" ? { unread: true } : filter === "snoozed" ? { snoozed: true } : {}, schemas.inbox),
  channel: (channel: string) => spec("read", q.read, { target: channel, limit: 50 }, schemas.read),
  thread: (id: string) => spec("read", q.read, { target: id }, schemas.read),
  openTasks: () => spec("tasks", q.tasks, { state: "open" }, schemas.tasks),
  access: (scope: string) => spec("access", q.access, { scope }, schemas.access),
  check: (channel: string) => spec("check", q.check, { channel }, schemas.check),
  sync: () => spec("sync", q.sync, {}, schemas.sync),
  doneTasks: () => spec("tasks", q.tasks, { state: "completed|failed|canceled" }, schemas.tasks),
};

export const queryClient = new QueryClient({
  defaultOptions: {
    // Live streams keep shown queries fresh; cached ones refresh when shown again.
    queries: { staleTime: Infinity, gcTime: 10 * 60_000, refetchOnWindowFocus: false, retry: 1 },
  },
});

/** TanStack Query options for a live spec: a one-shot read, for prefetching. */
export function liveOptions<Input, Output>(s: LiveSpec<Input, Output>) {
  return queryOptions({
    queryKey: [s.name, s.input] as const,
    queryFn: () => client.query(s.reference, s.input as never, s.output as never) as Promise<Output>,
  });
}

/** Start loading a spec without waiting for it; the router's loaders use this. */
export function prefetch<Input, Output>(s: LiveSpec<Input, Output>) {
  void queryClient.prefetchQuery(liveOptions(s));
}

type QueryAtom = ReturnType<typeof client.queryAtom<unknown, unknown>>;
const atoms = new Map<string, QueryAtom>();

function atomFor<Input, Output>(s: LiveSpec<Input, Output>): QueryAtom {
  const key = JSON.stringify([s.name, s.input]);
  let atom = atoms.get(key);
  if (!atom) {
    atom = client.queryAtom(s.reference as never, s.input as never, s.output as never) as QueryAtom;
    atoms.set(key, atom);
  }
  return atom;
}

/** Read a live query: cached data at once, kept current by the live stream. */
export function useLive<Input, Output>(s: LiveSpec<Input, Output>) {
  const options = liveOptions(s);
  // The stream does the fetching while mounted; the query only reads the cache.
  const query = useQuery({ ...options, enabled: false });
  const stream = useAppQuery(atomFor(s));
  useEffect(() => {
    if (stream.data !== undefined) queryClient.setQueryData(options.queryKey, stream.data as Output);
  }, [stream.data]);
  const data = query.data;
  return { data, pending: data === undefined, error: data === undefined ? stream.error : undefined };
}

/** You, as the board sees you. */
export function useMe(): Actor | undefined {
  return useLive(live.overview()).data?.me;
}

/**
 * A thread's first message from any list already cached (a channel or the
 * inbox), so a thread page can show it while its own query loads.
 */
export function peekRoot(id: string): Message | undefined {
  for (const [, value] of queryClient.getQueriesData<{ threads?: ThreadSummary[]; items?: InboxItem[] }>({})) {
    const fromChannel = value?.threads?.find((t) => t.root.id === id)?.root;
    if (fromChannel) return fromChannel;
    const fromInbox = value?.items?.find((i) => i.thread === id)?.first;
    if (fromInbox) return fromInbox;
  }
  return undefined;
}

export const mutate = client.mutate;

// ---------------------------------------------------------------------------
// Files travel as base64 parts; 750,000 bytes encode to exactly 1,000,000 characters.

const PART_BYTES = 750_000;
const { Upload, Download } = S;
export type FileRef = Message["files"][number];

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Upload a file in parts; resolves to its id for `files` on post or reply. */
export async function uploadFile(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let id: string | undefined;
  for (let start = 0; start < bytes.length || id === undefined; start += PART_BYTES) {
    const done = start + PART_BYTES >= bytes.length;
    const part = toBase64(bytes.subarray(start, start + PART_BYTES));
    const result = await client.mutate(
      m.upload,
      id
        ? { file: id, base64: part, done }
        : { name: file.name, contentType: file.type || "application/octet-stream", base64: part, done },
      Upload,
    );
    id = result.id;
    if (done) break;
  }
  return id!;
}

const blobs = new Map<string, Promise<string>>();

/** An object URL for an attachment, fetched once per page load. */
export function fileUrl(ref: FileRef): Promise<string> {
  let url = blobs.get(ref.id);
  if (!url) {
    url = (async () => {
      const first = await client.query(q.download, { id: ref.id, part: 0 }, Download);
      const parts = [first.base64];
      for (let part = 1; part < first.parts; part++) {
        parts.push((await client.query(q.download, { id: ref.id, part }, Download)).base64);
      }
      const chunks = parts.map((p) => Uint8Array.from(atob(p), (c) => c.charCodeAt(0)));
      return URL.createObjectURL(new Blob(chunks, { type: ref.contentType }));
    })();
    url.catch(() => blobs.delete(ref.id));
    blobs.set(ref.id, url);
  }
  return url;
}

// ---------------------------------------------------------------------------
// A tiny toast store for failed writes. Up to three show at once.

type Toast = { id: number; text: string };
let toasts: Toast[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function toast(text: string) {
  const id = Date.now() + Math.random();
  toasts = [...toasts.slice(-2), { id, text }];
  emit();
  setTimeout(() => dismissToast(id), 8000);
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
    toast(describeError(error instanceof Error ? error.message : String(error)));
    return undefined;
  }
}

/**
 * A write with its pending state, for a button that says "Approving…" while
 * it runs. Failures show as a toast, or with `inline`, in `error` instead.
 */
export function useAction(inline = false) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run<T>(work: () => Promise<T>): Promise<T | undefined> {
    setBusy(true);
    setError(undefined);
    try {
      return await work();
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e);
      if (inline) setError(raw);
      else toast(describeError(raw));
      return undefined;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run, reset: () => setError(undefined) };
}
