/**
 * A write's result, applied to every cached read it changes, so the page
 * shows it at once instead of after a refetch.
 *
 * The board's writes return what they changed: a message (`post`, `reply`,
 * `edit`, `remove`, `react`, `label`), a task with its root message (the task
 * tools), or an inbox item (`inbox.mark`, `snooze`, `unsnooze`). Each is put
 * in place wherever a cached read holds it: a channel's threads, a thread's
 * messages and task, task lists, inbox items. A new thread goes to the top of
 * its channel, and a reply to the end of its thread.
 *
 * What a result can't say (counts, which list a task now belongs in, what an
 * agent did meanwhile) is left to Executor's change notice for the write,
 * which refetches what's shown once (`changes.ts`).
 */
import type { QueryClient } from "@tanstack/react-query";
import type { Input, Output, ToolName } from "./call.ts";
import type { InboxItem, Message, Task, ThreadSummary } from "./types.ts";

type Read = { threads?: readonly ThreadSummary[]; messages?: readonly Message[]; task?: Task };
type Items = { items: readonly InboxItem[] };
type Overview = { unread: number; channels: readonly { path: string; threads: number }[] };

/** The writes that add something to a list: a new thread, a reply, a task's new thread. */
const ADDS = new Set<ToolName>(["post", "reply", "tasks.create"]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isMessage = (v: unknown): v is Message =>
  isObject(v) && typeof v["id"] === "string" && typeof v["channel"] === "string" && typeof v["revision"] === "number" && Array.isArray(v["reactions"]);
const isTask = (v: unknown): v is Task => isObject(v) && typeof v["id"] === "string" && isMessage(v["message"]) && typeof v["state"] === "string";
const isInboxItem = (v: unknown): v is InboxItem => isObject(v) && typeof v["item"] === "string" && isMessage(v["first"]) && typeof v["unread"] === "boolean";
/** `post`, `reply` and `edit` return the message with any warnings. */
const isWritten = (v: unknown): v is { message: Message } => isObject(v) && isMessage(v["message"]) && Array.isArray(v["warnings"]);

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

/** Put a message in place wherever a read holds it. */
function withMessage(data: unknown, m: Message): unknown {
  if (Array.isArray(data)) {
    // A task list.
    return data.every(isTask) ? replaceIn(data as Task[], (t) => t.message.id === m.id, (t) => ({ ...t, message: m })) : data;
  }
  if (!isObject(data)) return data;
  let out: Record<string, unknown> = data;
  const read = data as Read & Partial<Items>;
  if (read.threads) {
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
  if (read.task?.message.id === m.id) out = { ...out, task: { ...read.task, message: m } };
  if (read.items) {
    const items = replaceIn(
      read.items,
      (i) => i.first.id === m.id || i.last?.id === m.id,
      (i) => ({ ...i, ...(i.first.id === m.id ? { first: m } : { last: m }) }),
    );
    if (items !== read.items) out = { ...out, items };
  }
  return out;
}

/** Put a task in place wherever a read holds it, and its root message too. */
function withTask(data: unknown, t: Task): unknown {
  const placed = Array.isArray(data) && data.every(isTask) ? replaceIn(data as Task[], (x) => x.id === t.id, () => t) : data;
  const read = placed as Read;
  const out = isObject(read) && read.task?.id === t.id ? { ...read, task: t } : placed;
  return withMessage(out, t.message);
}

/** Put an inbox item in place, and move the overview's unread count with it. */
function withInboxItem(client: QueryClient, item: InboxItem) {
  let was: boolean | undefined;
  client.setQueriesData<Items>({ queryKey: ["inbox.list"] }, (data) => {
    if (!data) return data;
    const items = replaceIn(
      data.items,
      (i) => i.item === item.item,
      (i) => {
        was ??= i.unread;
        return item;
      },
    );
    return items === data.items ? data : { ...data, items };
  });
  if (was !== undefined && was !== item.unread) {
    client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) => o && { ...o, unread: Math.max(0, o.unread + (item.unread ? 1 : -1)) });
  }
}

/** Whether a channel read (`read` of a channel or subtree) shows threads in this channel. */
const shows = (target: string, channel: string) => target === channel || (target.endsWith("/") && (channel === target.slice(0, -1) || channel.startsWith(target)));

/** A new thread at the top of its channel's cached reads, and one more thread in the sidebar's count. */
function withThread(client: QueryClient, m: Message) {
  for (const [key, data] of client.getQueriesData<Read>({ queryKey: ["read"] })) {
    const target = (key[1] as { target?: string } | undefined)?.target;
    if (!data?.threads || !target || !shows(target, m.channel) || data.threads.some((t) => t.root.id === m.id)) continue;
    client.setQueryData<Read>(key, { ...data, threads: [{ root: m, replyCount: 0 }, ...data.threads] });
  }
  client.setQueriesData<Overview>({ queryKey: ["overview"] }, (o) =>
    o && { ...o, channels: o.channels.map((c) => (c.path === m.channel ? { ...c, threads: c.threads + 1 } : c)) },
  );
}

/** A reply at the end of its thread's cached read, and as the latest reply in its channel's. */
function withReply(client: QueryClient, m: Message) {
  const root = m.re;
  if (!root) return;
  for (const [key, data] of client.getQueriesData<Read>({ queryKey: ["read"] })) {
    if (!data) continue;
    const target = (key[1] as { target?: string } | undefined)?.target;
    if (target === root && data.messages && !data.messages.some((x) => x.id === m.id)) {
      client.setQueryData<Read>(key, { ...data, messages: [...data.messages, m] });
    } else if (data.threads) {
      const threads = replaceIn(data.threads, (t) => t.root.id === root, (t) => ({ ...t, replyCount: t.replyCount + 1, latestReply: m }));
      if (threads !== data.threads) client.setQueryData<Read>(key, { ...data, threads });
    }
  }
}

/**
 * Apply a write's result to the cache, by its shape: a message, a task or an
 * inbox item is put in place wherever it's cached, and `post`, `reply` and
 * `tasks.create` also add theirs to the lists it belongs in. Returns whether
 * it applied anything: another result leaves the cache to a refetch.
 */
export function applyWrite<N extends ToolName>(client: QueryClient, name: N, _input: Input<N>, result: Output<N>): boolean {
  const r = result as unknown;
  const message = isWritten(r) ? r.message : isMessage(r) ? r : undefined;
  if (message) {
    if (ADDS.has(name)) {
      if (message.re) withReply(client, message);
      else withThread(client, message);
    }
    client.setQueriesData({}, (data: unknown) => withMessage(data, message));
    return true;
  }
  if (isTask(r)) {
    if (ADDS.has(name)) withThread(client, r.message);
    client.setQueriesData({}, (data: unknown) => withTask(data, r));
    return true;
  }
  if (isInboxItem(r)) {
    withInboxItem(client, r);
    return true;
  }
  return false;
}
