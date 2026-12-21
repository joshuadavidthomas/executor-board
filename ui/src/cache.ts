/**
 * A write's result, applied to every cached read it changes, so the page
 * shows it at once instead of after a refetch.
 *
 * The board's writes return what they changed: a message (`post`, `reply`,
 * `edit`, `remove`, `react`, `label`), a task with its root message (the task
 * tools), an inbox item (`inbox.mark`, `snooze`, `unsnooze`), and a few
 * smaller results (a follow, a new or deleted channel, your actor, a settings
 * read). Each is applied the way the server's reads would show it:
 *
 * - a message is put in place wherever it's cached, and its thread moves to
 *   the top of its channel (a channel lists threads by latest activity, and
 *   every change in a thread is activity); a new thread goes to the top, a
 *   reply to the end of its thread; editing a task's text ends its approval;
 * - a task goes into the task lists whose filters it now matches, in their
 *   order (oldest first), and out of the rest; the sidebar's counts move;
 * - an inbox item goes into the inbox tabs it now belongs in (snoozed or not,
 *   unread or not), newest first, and the unread count moves with it.
 *
 * What a result can't say (what an agent did meanwhile, a risk score, counts
 * of things not cached) is left to Executor's change notice for the write,
 * which refetches what's shown once (`changes.ts`).
 */
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import type { Input, Output, ToolName } from "./call.ts";
import type { Actor, InboxItem, Message, Task, ThreadSummary } from "./types.ts";

type Read = { threads?: readonly ThreadSummary[]; messages?: readonly Message[]; task?: Task };
type Items = { items: readonly InboxItem[] };
type OverviewChannel = { path: string; threads: number };
type Overview = { me: Actor; unread: number; channels: readonly OverviewChannel[]; tasks: Readonly<Record<string, number>> };
type Follows = {
  channels: readonly { channel: string; since: string }[];
  threads: readonly { thread: string; how: string; since: string; root?: Message }[];
};
type Filter = Readonly<Record<string, unknown>>;

/** The writes that add something to a list: a new thread, a reply, a task's new thread. */
const ADDS = new Set<ToolName>(["post", "reply", "tasks.create", "tasks.createMany"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isMessage = (v: unknown): v is Message =>
  isObject(v) && typeof v["id"] === "string" && typeof v["channel"] === "string" && typeof v["revision"] === "number" && Array.isArray(v["reactions"]);
const isTask = (v: unknown): v is Task => isObject(v) && typeof v["id"] === "string" && isMessage(v["message"]) && typeof v["state"] === "string";
const isInboxItem = (v: unknown): v is InboxItem => isObject(v) && typeof v["item"] === "string" && isMessage(v["first"]) && typeof v["unread"] === "boolean";
/** `post`, `reply` and `edit` return the message with any warnings. */
const isWritten = (v: unknown): v is { message: Message } => isObject(v) && isMessage(v["message"]) && Array.isArray(v["warnings"]);
const isFollowed = (v: unknown): v is { kind: string; target: string } => isObject(v) && typeof v["kind"] === "string" && typeof v["target"] === "string";
const isChannel = (v: unknown): v is OverviewChannel => isObject(v) && typeof v["path"] === "string" && typeof v["threads"] === "number";
const isActor = (v: unknown): v is Actor => isObject(v) && typeof v["id"] === "string" && typeof v["handle"] === "string" && typeof v["principal"] === "string";

/** A query's input: the second part of its key. */
const filterOf = (key: QueryKey): Filter => (isObject(key[1]) ? key[1] : {});

/** Replace by id in a list, keeping the list itself when nothing matched. */
function replaceIn<T>(list: readonly T[], match: (item: T) => boolean, next: (item: T) => T): readonly T[] {
  let changed = false;
  const out = list.map((item) => {
    if (!match(item)) return item;
    changed = true;
    return next(item);
  });
  return changed ? out : list;
}

/** Put `item` where `filter` says it belongs in `list`, sorted by `order`, or take it out. */
function place<T>(list: readonly T[], item: T, same: (x: T) => boolean, belongs: boolean, order: (a: T, b: T) => number): readonly T[] {
  const without = list.filter((x) => !same(x));
  if (!belongs) return without.length === list.length ? list : without;
  return [...without, item].sort(order);
}

/** Whether a channel read (`read` of a channel or subtree, or a `channel` filter) covers this channel. */
const covers = (target: string, channel: string) => target === channel || (target.endsWith("/") && (channel === target.slice(0, -1) || channel.startsWith(target)));

/** Every cached query of a tool, with its key. */
const cached = <T>(client: QueryClient, tool: ToolName) => client.getQueriesData<T>({ queryKey: [tool] });

// Messages and threads -------------------------------------------------------

/** Put a message in place wherever a read holds it. */
function withMessage(data: unknown, m: Message): unknown {
  if (!isObject(data) || Array.isArray(data)) return data;
  let out: Record<string, unknown> = data;
  const read = data as Read & Partial<Items>;
  // A read says its kind; the follows list's `threads` are follows, not summaries.
  const isRead = typeof data["kind"] === "string";
  if (isRead && read.threads) {
    const threads = replaceIn(
      read.threads,
      (t) => t.root.id === m.id || t.latestReply?.id === m.id,
      (t) => ({ ...t, ...(t.root.id === m.id ? { root: m } : { latestReply: m }) }),
    );
    if (threads !== read.threads) out = { ...out, threads };
  }
  if (read.messages) {
    const messages = replaceIn(read.messages, (x) => x.id === m.id, () => m);
    if (messages !== read.messages) out = { ...out, messages };
  }
  if (read.items) {
    const items = replaceIn(
      read.items,
      (i) => i.first.id === m.id || i.last?.id === m.id,
      (i) => ({ ...i, ...(i.first.id === m.id ? { first: m } : { last: m }) }),
    );
    if (items !== read.items) out = { ...out, items };
  }
  const follows = data as Partial<Follows>;
  if (!isRead && follows.threads) {
    const threads = replaceIn(follows.threads, (t) => t.root?.id === m.id, (t) => ({ ...t, root: m }));
    if (threads !== follows.threads) out = { ...out, threads };
  }
  return out;
}

/** Move a thread to the top of the channel reads that list it: every change in a thread is activity. */
function bumpThread(client: QueryClient, thread: string) {
  for (const [key, data] of cached<Read>(client, "read")) {
    const at = data?.threads?.findIndex((t) => t.root.id === thread) ?? -1;
    if (!data?.threads || at <= 0) continue;
    const threads = [data.threads[at]!, ...data.threads.slice(0, at), ...data.threads.slice(at + 1)];
    client.setQueryData<Read>(key, { ...data, threads });
  }
}

/** A new thread at the top of its channel's cached reads, and one more thread in the sidebar's count. */
function addThread(client: QueryClient, m: Message) {
  for (const [key, data] of cached<Read>(client, "read")) {
    const target = filterOf(key)["target"];
    if (!data?.threads || typeof target !== "string" || !covers(target, m.channel) || data.threads.some((t) => t.root.id === m.id)) continue;
    // A channel read is a page of its newest threads; the new one pushes the last off a full page.
    const limit = typeof filterOf(key)["limit"] === "number" ? (filterOf(key)["limit"] as number) : 25;
    client.setQueryData<Read>(key, { ...data, threads: [{ root: m, replyCount: 0 }, ...data.threads].slice(0, Math.max(limit, data.threads.length)) });
  }
  client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) =>
    o && { ...o, channels: o.channels.map((c) => (c.path === m.channel ? { ...c, threads: c.threads + 1 } : c)) },
  );
}

/** A reply at the end of its thread's cached read, and as the latest reply in its channel's. */
function addReply(client: QueryClient, m: Message) {
  const root = m.re;
  if (!root) return;
  for (const [key, data] of cached<Read>(client, "read")) {
    if (!data) continue;
    if (filterOf(key)["target"] === root && data.messages && !data.messages.some((x) => x.id === m.id)) {
      client.setQueryData<Read>(key, { ...data, messages: [...data.messages, m] });
    } else if (data.threads) {
      const threads = replaceIn(data.threads, (t) => t.root.id === root, (t) => ({ ...t, replyCount: t.replyCount + 1, latestReply: m }));
      if (threads !== data.threads) client.setQueryData<Read>(key, { ...data, threads });
    }
  }
}

/** A message's change, everywhere: in place, its thread to the top, and the task it roots. */
function applyMessage(client: QueryClient, name: ToolName, m: Message) {
  if (ADDS.has(name)) {
    if (m.re) addReply(client, m);
    else addThread(client, m);
  }
  const task = findTask(client, (t) => t.message.id === m.id);
  // Editing a task's text ends its approval: one approves a revision.
  if (task) applyTask(client, withoutStaleApproval({ ...task, message: m }), task);
  const wasLive = findMessage(client, m.id)?.deleted === false;
  client.setQueriesData({}, (data: unknown) => withMessage(data, m));
  if (m.deleted && m.re && wasLive) removeReply(client, m);
  bumpThread(client, m.re ?? m.id);
}

/**
 * A deleted reply leaves its thread's summary: one fewer live reply, and the
 * latest is the live one before it (from the thread, if it's cached; else
 * none until the refetch says).
 */
function removeReply(client: QueryClient, m: Message) {
  const root = m.re!;
  let thread: readonly Message[] | undefined;
  for (const [key, data] of cached<Read>(client, "read")) if (filterOf(key)["target"] === root && data?.messages) thread = data.messages;
  const previous = thread?.filter((x) => x.re === root && !x.deleted && x.id !== m.id).at(-1);
  for (const [key, data] of cached<Read>(client, "read")) {
    if (!data?.threads) continue;
    const threads = replaceIn(
      data.threads,
      (t) => t.root.id === root,
      (t) => {
        const { latestReply, ...rest } = t;
        const latest = latestReply?.id === m.id ? previous : latestReply;
        return { ...rest, replyCount: Math.max(0, t.replyCount - 1), ...(latest ? { latestReply: latest } : {}) };
      },
    );
    if (threads !== data.threads) client.setQueryData<Read>(key, { ...data, threads });
  }
}

// Tasks ----------------------------------------------------------------------

const OPEN = ["waiting", "ready", "claimed", "blocked"];
/** Filters a task list's input may hold that the page can apply; any other leaves its membership to the refetch. */
const TASK_FILTERS = new Set(["state", "channel", "needsApproval", "limit"]);

const needsApproval = (t: Task) => t.approvalRequired && !t.approval;

function withoutStaleApproval(t: Task): Task {
  if (!t.approval || t.approval.revision === t.message.revision) return t;
  const { approval: _, ...rest } = t;
  return rest as Task;
}

/** Whether a task belongs in a `tasks.list` with this input; undefined when the page can't tell. */
function taskBelongs(filter: Filter, t: Task): boolean | undefined {
  if (Object.keys(filter).some((k) => !TASK_FILTERS.has(k))) return undefined;
  const state = typeof filter["state"] === "string" ? filter["state"] : "open";
  if (state !== "all" && !(state === "open" ? OPEN : state.split("|")).includes(t.state)) return false;
  if (typeof filter["channel"] === "string" && !covers(filter["channel"], t.channel)) return false;
  if (typeof filter["needsApproval"] === "boolean" && needsApproval(t) !== filter["needsApproval"]) return false;
  return true;
}

/** `tasks.list`'s order: oldest first. */
const taskOrder = (a: Task, b: Task) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** A task as cached, wherever it is: a task list, or a thread's read. */
function findTask(client: QueryClient, match: (t: Task) => boolean): Task | undefined {
  for (const [, list] of cached<readonly Task[]>(client, "tasks.list")) {
    const found = list?.find(match);
    if (found) return found;
  }
  for (const [, data] of cached<Read>(client, "read")) if (data?.task && match(data.task)) return data.task;
  return undefined;
}

/** A task's change: into the lists it now belongs in and out of the rest, in its thread's read, and in the sidebar's counts. */
function applyTask(client: QueryClient, t: Task, before: Task | undefined, created = false) {
  for (const [key, list] of cached<readonly Task[]>(client, "tasks.list")) {
    if (!Array.isArray(list)) continue;
    const filter = filterOf(key);
    const belongs = taskBelongs(filter, t);
    const same = (x: Task) => x.id === t.id;
    let next: readonly Task[];
    if (belongs === undefined) next = replaceIn(list, same, () => t);
    else {
      // A full page ends where its limit cut it; a task past its end isn't on it.
      const limit = typeof filter["limit"] === "number" ? filter["limit"] : undefined;
      const last = list.at(-1);
      const past = limit !== undefined && list.length >= limit && !list.some(same) && last !== undefined && taskOrder(t, last) > 0;
      next = place(list, t, same, belongs && !past, taskOrder);
    }
    if (next !== list) client.setQueryData(key, next);
  }
  for (const [key, data] of cached<Read>(client, "read")) {
    if (data?.task?.id === t.id) client.setQueryData<Read>(key, { ...data, task: t });
  }
  const from = created ? undefined : before?.state;
  if (created || (from !== undefined && from !== t.state)) {
    client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) => {
      if (!o) return o;
      const tasks: Record<string, number> = { ...o.tasks, [t.state]: (o.tasks[t.state] ?? 0) + 1 };
      if (from !== undefined) tasks[from] = (tasks[from] ?? 0) - 1;
      // The server counts only states that have tasks.
      for (const [state, n] of Object.entries(tasks)) if (n <= 0) delete tasks[state];
      return { ...o, tasks };
    });
  }
}

// Inbox ----------------------------------------------------------------------

const INBOX_FILTERS = new Set(["unread", "read", "snoozed", "limit"]);

const awake = (i: InboxItem, now: number) => !i.snoozedUntil || Date.parse(i.snoozedUntil) <= now;
/** What the overview's unread count counts: shown, with something unread. */
const countsUnread = (i: InboxItem, now: number) => awake(i, now) && i.unread;

/** Whether an item belongs in an `inbox.list` with this input; undefined when the page can't tell. */
function itemBelongs(filter: Filter, i: InboxItem, now: number): boolean | undefined {
  if (Object.keys(filter).some((k) => !INBOX_FILTERS.has(k))) return undefined;
  if (filter["snoozed"] === true) return !awake(i, now);
  if (!awake(i, now)) return false;
  if (filter["unread"] === true && !i.unread) return false;
  if (filter["read"] === true && i.unread) return false;
  return true;
}

/** `inbox.list`'s order: what changed last first. */
const itemOrder = (a: InboxItem, b: InboxItem) => b.updatedAt.localeCompare(a.updatedAt) || b.item.localeCompare(a.item);

function findItem(client: QueryClient, id: string): InboxItem | undefined {
  for (const [, data] of cached<Items>(client, "inbox.list")) {
    const found = data?.items.find((i) => i.item === id);
    if (found) return found;
  }
  return undefined;
}

/** An inbox item's change (or its removal): into the tabs it belongs in, out of the rest, and the unread count with it. */
function applyItem(client: QueryClient, id: string, item: InboxItem | undefined) {
  const now = Date.now();
  const before = findItem(client, id);
  for (const [key, data] of cached<Items>(client, "inbox.list")) {
    if (!data) continue;
    const same = (i: InboxItem) => i.item === id;
    const belongs = item ? itemBelongs(filterOf(key), item, now) : false;
    const items =
      belongs === undefined && item
        ? replaceIn(data.items, same, () => item)
        : place(data.items, item as InboxItem, same, belongs ?? false, itemOrder);
    if (items !== data.items) client.setQueryData<Items>(key, { ...data, items });
  }
  if (!before) return;
  const delta = Number(item ? countsUnread(item, now) : false) - Number(countsUnread(before, now));
  if (delta) client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) => o && { ...o, unread: Math.max(0, o.unread + delta) });
}

// Follows, channels, you -----------------------------------------------------

function applyFollow(client: QueryClient, followed: { kind: string; target: string }, following: boolean) {
  const since = new Date().toISOString();
  const root = following && followed.kind === "thread" ? findMessage(client, followed.target) : undefined;
  client.setQueriesData<Follows>({ queryKey: ["inbox.follows"] }, (f) => {
    if (!f) return f;
    if (followed.kind === "channel") {
      const channels = f.channels.filter((c) => c.channel !== followed.target);
      return { ...f, channels: following ? [{ channel: followed.target, since }, ...channels] : channels };
    }
    const threads = f.threads.filter((t) => t.thread !== followed.target);
    return { ...f, threads: following ? [{ thread: followed.target, how: "asked", since, ...(root ? { root } : {}) }, ...threads] : threads };
  });
}

function findMessage(client: QueryClient, id: string): Message | undefined {
  for (const [, data] of cached<Read>(client, "read")) {
    const found = data?.messages?.find((m) => m.id === id) ?? data?.threads?.find((t) => t.root.id === id)?.root;
    if (found) return found;
  }
  return undefined;
}

/** A new channel in the sidebar, in its place (by path). */
function addChannel(client: QueryClient, channel: OverviewChannel) {
  client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) =>
    o && !o.channels.some((c) => c.path === channel.path)
      ? { ...o, channels: [...o.channels, channel].sort((a, b) => a.path.localeCompare(b.path)) }
      : o,
  );
}

// Deleted channels -----------------------------------------------------------

const isRemoved = (v: unknown): v is { channels: readonly string[] } =>
  isObject(v) && Array.isArray(v["channels"]) && isObject(v["removed"]);

/** The channel a cached query is about: a thread's read by its messages, any other by its target, channel or scope. */
function channelOf(key: QueryKey, data: unknown): string | undefined {
  const read = data as Read | undefined;
  const thread = read?.messages?.[0]?.channel ?? read?.task?.channel;
  if (thread) return thread;
  const filter = filterOf(key);
  const named = [filter["target"], filter["channel"], filter["scope"]].find((v) => typeof v === "string") as string | undefined;
  return named?.replace(/\/$/, "");
}

const orphaned = new WeakSet<Query>();

/** Whether a refresh should refetch this query: not one of a deleted channel, which would only fail. */
export const refreshes = (query: Query) => !orphaned.has(query);

/**
 * Deleted channels leave every cached read: the sidebar, the task lists and
 * the inbox (with their counts), your follows and the threads of a subtree.
 * Their own reads (the channel, its threads, its settings) are dropped once
 * nothing shows them, so a page still open on one doesn't fetch a channel
 * that's gone.
 */
function removeChannels(client: QueryClient, paths: readonly string[]) {
  const gone = new Set(paths);
  const now = Date.now();
  const tasks = new Map<string, Task>();
  for (const [key, list] of cached<readonly Task[]>(client, "tasks.list")) {
    if (!Array.isArray(list)) continue;
    for (const t of list) if (gone.has(t.channel)) tasks.set(t.id, t);
    const next = list.filter((t) => !gone.has(t.channel));
    if (next.length !== list.length) client.setQueryData(key, next);
  }
  const unread = new Set<string>();
  for (const [key, data] of cached<Items>(client, "inbox.list")) {
    if (!data) continue;
    for (const i of data.items) if (gone.has(i.channel) && countsUnread(i, now)) unread.add(i.item);
    const items = data.items.filter((i) => !gone.has(i.channel));
    if (items.length !== data.items.length) client.setQueryData<Items>(key, { ...data, items });
  }
  client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) => {
    if (!o) return o;
    const counts: Record<string, number> = { ...o.tasks };
    for (const t of tasks.values()) counts[t.state] = (counts[t.state] ?? 0) - 1;
    for (const [state, n] of Object.entries(counts)) if (n <= 0) delete counts[state];
    return { ...o, channels: o.channels.filter((c) => !gone.has(c.path)), tasks: counts, unread: Math.max(0, o.unread - unread.size) };
  });
  client.setQueriesData<Follows>({ queryKey: ["inbox.follows"] }, (f) =>
    f && { ...f, channels: f.channels.filter((c) => !gone.has(c.channel)), threads: f.threads.filter((t) => !t.root || !gone.has(t.root.channel)) },
  );
  for (const [key, data] of cached<Read>(client, "read")) {
    if (!data?.threads) continue;
    const threads = data.threads.filter((t) => !gone.has(t.root.channel));
    if (threads.length !== data.threads.length) client.setQueryData<Read>(key, { ...data, threads });
  }
  const cache = client.getQueryCache();
  for (const query of cache.findAll({ predicate: (q) => gone.has(channelOf(q.queryKey, q.state.data) ?? "") })) {
    if (query.getObserversCount() === 0) {
      cache.remove(query);
      continue;
    }
    // Still shown (the page or dialog it was deleted from, until it leaves): it isn't refreshed, only dropped.
    orphaned.add(query);
    const stop = cache.subscribe((event) => {
      if (event.query !== query || event.type !== "observerRemoved" || query.getObserversCount() > 0) return;
      stop();
      cache.remove(query);
    });
  }
}

// Settings ---------------------------------------------------------------------

/**
 * Settings writes that return just what a read returns: the scope's access
 * list, approval policy or risk policy, or the whole sync list. Their result
 * replaces that read; what they change elsewhere (who can see what, which
 * tasks need approval) comes with the change notice's refetch.
 */
const SETTINGS: Partial<Record<ToolName, { read: ToolName; input: (input: Filter) => Filter }>> = {
  "access.grant": { read: "access.list", input: (i) => ({ scope: i["scope"] }) },
  "access.revoke": { read: "access.list", input: (i) => ({ scope: i["scope"] }) },
  "access.setPrivate": { read: "access.list", input: (i) => ({ scope: i["scope"] }) },
  "approvals.configure": { read: "approvals.status", input: (i) => ({ scope: i["scope"] }) },
  "risk.configure": { read: "risk.status", input: (i) => ({ scope: i["scope"] }) },
  "sync.link": { read: "sync.list", input: () => ({}) },
  "sync.unlink": { read: "sync.list", input: () => ({}) },
};

/** The sidebar's lock on each channel a privacy change covers, from the private scopes the result lists. */
function applyPrivacy(client: QueryClient, scope: string, privateScopes: readonly string[]) {
  client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) => {
    if (!o) return o;
    const channels = replaceIn(
      o.channels as readonly (OverviewChannel & { private?: boolean })[],
      (c) => covers(scope, c.path),
      (c) => {
        const { private: _, ...rest } = c;
        return privateScopes.some((p) => covers(p, c.path)) ? { ...rest, private: true } : rest;
      },
    );
    return channels === o.channels ? o : { ...o, channels };
  });
}

// ----------------------------------------------------------------------------

/**
 * Apply a write's result to the cache, by its shape (and, for what adds to a
 * list or what a result alone can't tell apart, the write's name). Returns
 * whether it applied anything: another result leaves the cache to a refetch.
 */
export function applyWrite<N extends ToolName>(client: QueryClient, name: N, input: Input<N>, result: Output<N>): boolean {
  const r = result as unknown;
  const message = isWritten(r) ? r.message : isMessage(r) ? r : undefined;
  if (message) {
    applyMessage(client, name, message);
    return true;
  }
  // `tasks.createMany` returns its plan's tasks, in order.
  const tasks = isTask(r) ? [r] : Array.isArray(r) && r.length > 0 && r.every(isTask) ? r : undefined;
  if (tasks) {
    const created = name === "tasks.create" || name === "tasks.createMany";
    for (const t of tasks) {
      if (created) addThread(client, t.message);
      applyTask(client, t, findTask(client, (x) => x.id === t.id), created);
      client.setQueriesData({}, (data: unknown) => withMessage(data, t.message));
      bumpThread(client, t.message.id);
    }
    return true;
  }
  if (isInboxItem(r)) {
    applyItem(client, r.item, r);
    return true;
  }
  const removing = name === "inbox.remove" ? (input as { id?: unknown }).id : undefined;
  if (typeof removing === "string") {
    applyItem(client, removing, undefined);
    return true;
  }
  if ((name === "inbox.follow" || name === "inbox.unfollow") && isFollowed(r)) {
    applyFollow(client, r, name === "inbox.follow");
    return true;
  }
  if (name === "channels.create" && isChannel(r)) {
    addChannel(client, r);
    return true;
  }
  if (name === "handle.set" && isActor(r)) {
    client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) => (o && o.me.id === r.id ? { ...o, me: r } : o));
    return true;
  }
  if (name === "channels.remove" && isRemoved(r)) {
    removeChannels(client, r.channels);
    return true;
  }
  const setting = SETTINGS[name];
  if (setting && isObject(r)) {
    const filter = setting.input(input as Filter);
    const key = [setting.read, filter];
    if (client.getQueryData(key) !== undefined) client.setQueryData(key, r);
    const scope = filter["scope"];
    if (name === "access.setPrivate" && typeof scope === "string" && Array.isArray(r["private"])) applyPrivacy(client, scope, r["private"] as string[]);
    return true;
  }
  // A copy now is the latest run, and the latest landed one if it landed.
  if (name === "backups.run" && isObject(r)) {
    client.setQueryData<Record<string, unknown>>(["backups.status", {}], (s) => s && { ...s, last: r, ...(r["key"] ? { landed: r } : {}) });
    return true;
  }
  return false;
}
