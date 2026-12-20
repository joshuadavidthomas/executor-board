/**
 * Live queries, cached by TanStack Query.
 *
 * TanStack Query owns the cache: a page you come back to renders from it at
 * once, and the router prefetches a page's queries on hover or touch.
 * Executor tells the page each time the app's data changed (`changes.ts`),
 * whoever wrote it: you here, another member, or an agent over MCP. Each
 * change marks every query stale, so what's on screen fetches again.
 */
import { QueryClient, queryOptions, useQuery } from "@tanstack/react-query";
import { call, type Input, type Output, type ToolName } from "./call.ts";
import { applyWrite } from "./cache.ts";
import { beginWrite } from "./changes.ts";
import { BoardCallError, describeError } from "./errors.ts";
import type { InboxItem, Message, ThreadSummary } from "./types.ts";

export type LiveSpec<N extends ToolName> = { readonly name: N; readonly input: Input<N> };

const spec = <N extends ToolName>(name: N, input: Input<N>): LiveSpec<N> => ({ name, input });

export type InboxFilter = "all" | "unread" | "snoozed";

/** Every query the UI runs, so pages and the router's loaders agree on inputs. */
export const live = {
  overview: () => spec("overview", {}),
  follows: () => spec("inbox.follows", {}),
  inbox: (filter: InboxFilter) => spec("inbox.list", filter === "unread" ? { unread: true } : filter === "snoozed" ? { snoozed: true } : {}),
  channel: (channel: string) => spec("read", { target: channel, limit: 50 }),
  thread: (id: string) => spec("read", { target: id }),
  openTasks: () => spec("tasks.list", { state: "open" }),
  doneTasks: () => spec("tasks.list", { state: "completed|failed|canceled" }),
  /** A channel's open tasks still waiting for an approval, for its thread list. */
  unapproved: (channel: string) => spec("tasks.list", { channel, state: "open", needsApproval: true }),
  access: (scope: string) => spec("access.list", { scope }),
  check: (channel: string) => spec("access.check", { channel }),
  approvals: (scope: string) => spec("approvals.status", { scope }),
  risk: (scope: string) => spec("risk.status", { scope }),
  sync: () => spec("sync.list", {}),
  /** What deleting a channel takes with it, and what protects it. */
  removal: (channel: string) => spec("channels.removal", { channel }),
};

/** A board refusal (4xx) won't change on a retry; the network or a 5xx might. */
const retry = (failures: number, error: unknown) =>
  failures < 1 && !(error instanceof BoardCallError && error.status !== undefined && error.status < 500);

export const queryClient = new QueryClient({
  defaultOptions: {
    // Changes from Executor keep shown queries fresh; cached ones refresh when shown again.
    queries: { staleTime: Infinity, gcTime: 10 * 60_000, refetchOnWindowFocus: false, retry },
  },
});

/** TanStack Query options for a spec: a one-shot read, for prefetching and for `useLive`. */
export function liveOptions<N extends ToolName>(s: LiveSpec<N>) {
  return queryOptions({
    queryKey: [s.name, s.input] as const,
    queryFn: () => call(s.name, s.input),
  });
}

/** Start loading a spec without waiting for it; the router's loaders use this. */
export function prefetch<N extends ToolName>(s: LiveSpec<N>) {
  void queryClient.prefetchQuery(liveOptions(s));
}

/** Read a live query: cached data at once, kept current by Executor's changes. `error` is a sentence. */
export function useLive<N extends ToolName>(s: LiveSpec<N>, enabled = true) {
  const query = useQuery({ ...liveOptions(s), enabled });
  const data = query.data as Output<N> | undefined;
  return { data, pending: enabled && data === undefined && !query.isError, error: query.isError ? describeError(query.error) : undefined };
}

/**
 * Run a write and show it in this tab at once: its result goes straight into
 * the cached reads it changes (`cache.ts`), and Executor's change notice for
 * the write then refetches what's shown, once (`changes.ts`). A write the
 * cache can't apply refetches at once instead. Throws what `call` throws.
 */
export async function write<N extends ToolName>(name: N, input: Input<N>): Promise<Output<N>> {
  const end = beginWrite(queryClient);
  let result: Output<N>;
  try {
    result = await call(name, input);
  } catch (error) {
    end(false);
    throw error;
  }
  // A read still in flight started before the write; its answer would undo the patch.
  await queryClient.cancelQueries();
  end(applyWrite(queryClient, name, input, result));
  return result;
}

/**
 * Take removed channels out of the cached sidebar at once, rather than wait
 * for the refetch a write starts; that refetch then confirms it.
 */
export function forgetChannels(paths: readonly string[]) {
  const gone = new Set(paths);
  queryClient.setQueryData(liveOptions(live.overview()).queryKey, (o) => o && { ...o, channels: o.channels.filter((c) => !gone.has(c.path)) });
}

/** Drop cached reads of removed channels, once nothing shows them. */
export function dropChannelReads(paths: readonly string[]) {
  const gone = new Set(paths);
  queryClient.removeQueries({
    predicate: ({ queryKey: [, input] }) => {
      const i = input as { target?: string; channel?: string; scope?: string } | undefined;
      return [i?.target, i?.channel, i?.scope].some((p) => p !== undefined && gone.has(p));
    },
  });
}

/**
 * A thread's first message from any list already cached (a channel or the
 * inbox), so a thread page can show it while its own query loads.
 */
export function peekRoot(id: string): Message | undefined {
  for (const [, value] of queryClient.getQueriesData<{ threads?: readonly ThreadSummary[]; items?: readonly InboxItem[] }>({})) {
    const fromChannel = value?.threads?.find((t) => t.root.id === id)?.root;
    if (fromChannel) return fromChannel;
    const fromInbox = value?.items?.find((i) => i.thread === id)?.first;
    if (fromInbox) return fromInbox;
  }
  return undefined;
}

/** You, as the board sees you. */
export function useMe() {
  return useLive(live.overview()).data?.me;
}
