/**
 * Live queries, cached by TanStack Query.
 *
 * TanStack Query owns the cache. A route's loader waits for the reads its page
 * shows (`load`), so a page renders whole, never filling in piece by piece; a
 * page you come back to renders from the cache at once, and the router starts
 * a page's reads on hover or touch so they're usually done by the click.
 * Executor tells the page each time the app's data changed (`changes.ts`),
 * whoever wrote it: you here, another member, or an agent over MCP. Each
 * change marks every query stale, so what's on screen fetches again.
 */
import { QueryClient, queryOptions, useQuery } from "@tanstack/react-query";
import { call, type Input, type Output, type ToolName } from "./call.ts";
import { applyWrite } from "./cache.ts";
import { beginWrite } from "./changes.ts";
import { BoardCallError, describeError } from "./errors.ts";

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
  /** The nightly copy to R2, and whether the board is empty enough to restore into. Only for whoever manages the whole board. */
  backups: () => spec("backups.status", {}),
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

/** Start loading a spec without waiting for it, for a read the page doesn't show. */
export function prefetch<N extends ToolName>(s: LiveSpec<N>) {
  void queryClient.prefetchQuery(liveOptions(s));
}

/**
 * Wait for the reads a page shows: cached ones at once, the rest from the
 * board. A failed read doesn't fail the route; its query keeps the error and
 * the page shows it.
 */
export async function load(...specs: LiveSpec<ToolName>[]): Promise<void> {
  await Promise.allSettled(specs.map((s) => queryClient.ensureQueryData(liveOptions(s))));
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

/** You, as the board sees you. */
export function useMe() {
  return useLive(live.overview()).data?.me;
}
