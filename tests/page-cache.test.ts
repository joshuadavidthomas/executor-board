// The page applies a write's result to its cached reads (ui/src/cache.ts)
// instead of refetching. Each case seeds a cache with real reads, applies a
// real write's result, and checks the patched cache against a fresh read.
import { expect, it } from "@effect/vitest";
import { QueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { applyWrite } from "../ui/src/cache.ts";
import { crew, makeBoard, type Calls } from "./harness.ts";

const ids = (list: readonly { id: string }[]) => list.map((m) => m.id);

/** A cache holding what ada's page shows: #dev, a thread in it, open tasks, the overview and bob's inbox. */
const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const { page } = yield* crew(board, "ada", "bob");
  const ada = page.ada;
  const bob = page.bob;
  const root = (yield* ada("post", { channel: "dev", text: "first, @bob" })).message;
  const client = new QueryClient();
  const keys = {
    channel: ["read", { target: "dev", limit: 50 }],
    thread: ["read", { target: root.id }],
    tasks: ["tasks.list", { state: "open" }],
    overview: ["overview", {}],
    inbox: ["inbox.list", {}],
  } as const;
  const fresh = {
    channel: () => ada("read", { target: "dev", limit: 50 }),
    thread: () => ada("read", { target: root.id }),
    tasks: () => ada("tasks.list", { state: "open" }),
    overview: (who: Calls = ada) => who("overview", {}),
    inbox: () => bob("inbox.list", {}),
  };
  const seed = Effect.gen(function* () {
    client.setQueryData(keys.channel, yield* fresh.channel());
    client.setQueryData(keys.thread, yield* fresh.thread());
    client.setQueryData(keys.tasks, yield* fresh.tasks());
    client.setQueryData(keys.overview, yield* fresh.overview());
    client.setQueryData(keys.inbox, yield* fresh.inbox());
  });
  yield* seed;
  /** Run a write as `who` and apply its result, as `write()` does. */
  const write = (who: Calls, name: string, input: Record<string, unknown>) =>
    Effect.map(who(name, input), (result) => ({ result, applied: applyWrite(client, name as never, input as never, result as never) }));
  const cached = (key: readonly unknown[]) => client.getQueryData(key) as any;
  return { ada, bob, root, client, keys, fresh, seed, write, cached };
});

it.effect("a new thread goes to the top of its channel, and the sidebar counts it", () =>
  Effect.gen(function* () {
    const { ada, keys, fresh, write, cached } = yield* setup;
    const { applied } = yield* write(ada, "post", { channel: "dev", text: "second" });
    expect(applied).toBe(true);
    expect(cached(keys.channel).threads.map((t: any) => t.root)).toEqual((yield* fresh.channel()).threads.map((t: any) => t.root));
    const count = (o: any) => o.channels.find((c: any) => c.path === "dev").threads;
    expect(count(cached(keys.overview))).toBe(count(yield* fresh.overview()));
    yield* write(ada, "post", { channel: "general", text: "elsewhere" });
    expect(cached(keys.channel).threads).toHaveLength(2);
  }).pipe(Effect.scoped),
);

it.effect("a reply goes to the end of its thread, and is its channel's latest", () =>
  Effect.gen(function* () {
    const { bob, root, keys, fresh, write, cached } = yield* setup;
    yield* write(bob, "reply", { id: root.id, text: "on it" });
    expect(ids(cached(keys.thread).messages)).toEqual(ids((yield* fresh.thread()).messages));
    const summary = (r: any) => r.threads.find((t: any) => t.root.id === root.id);
    const now = summary(yield* fresh.channel());
    expect(summary(cached(keys.channel))).toMatchObject({ replyCount: now.replyCount, latestReply: { id: now.latestReply.id } });
  }).pipe(Effect.scoped),
);

it.effect("an edit, a reaction and a delete show wherever the message is cached", () =>
  Effect.gen(function* () {
    const { ada, bob, root, keys, fresh, write, cached } = yield* setup;
    yield* write(ada, "edit", { id: root.id, text: "first, edited" });
    yield* write(bob, "react", { id: root.id, emoji: "eyes" });
    const same = (a: any, b: any) => expect({ text: a.text, revision: a.revision, reactions: a.reactions, deleted: a.deleted }).toEqual({
      text: b.text, revision: b.revision, reactions: b.reactions, deleted: b.deleted,
    });
    same(cached(keys.thread).messages[0], (yield* fresh.thread()).messages[0]);
    same(cached(keys.channel).threads[0].root, (yield* fresh.channel()).threads[0].root);
    const reply = (yield* write(bob, "reply", { id: root.id, text: "oops" })).result.message;
    yield* write(bob, "remove", { id: reply.id });
    const gone = (r: any) => r.messages.find((m: any) => m.id === reply.id);
    same(gone(cached(keys.thread)), gone(yield* fresh.thread()));
    expect(cached(keys.channel).threads[0].latestReply.deleted).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("a task's change shows in task lists, its thread and its channel", () =>
  Effect.gen(function* () {
    const { ada, keys, fresh, seed, write, cached, client } = yield* setup;
    const task = (yield* write(ada, "tasks.create", { channel: "dev", text: "ship it" })).result;
    expect(cached(keys.channel).threads[0].root.id).toBe(task.message.id);
    yield* seed;
    const thread = ["read", { target: task.message.id }];
    client.setQueryData(thread, yield* ada("read", { target: task.message.id }));
    const { applied } = yield* write(ada, "tasks.cancel", { id: task.id, reason: "not now" });
    expect(applied).toBe(true);
    const done = (yield* ada("tasks.list", { state: "all" })).find((t: any) => t.id === task.id);
    expect(cached(keys.tasks).find((t: any) => t.id === task.id)).toEqual(done);
    expect(cached(thread).task).toEqual(done);
    const badge = (r: any) => r.threads.find((t: any) => t.root.id === task.message.id).root.labels;
    expect(badge(cached(keys.channel))).toEqual(badge(yield* fresh.channel()));
  }).pipe(Effect.scoped),
);

it.effect("marking an inbox item read moves the unread count with it", () =>
  Effect.gen(function* () {
    const { bob, keys, fresh, write, client } = yield* setup;
    client.setQueryData(keys.overview, yield* fresh.overview(bob));
    const item = (client.getQueryData(keys.inbox) as any).items[0];
    expect(item.unread).toBe(true);
    yield* write(bob, "inbox.mark", { id: item.item });
    expect((client.getQueryData(keys.inbox) as any).items).toEqual((yield* fresh.inbox()).items);
    expect((client.getQueryData(keys.overview) as any).unread).toBe((yield* fresh.overview(bob)).unread);
  }).pipe(Effect.scoped),
);

it.effect("a write the cache doesn't know is left to a refetch", () =>
  Effect.gen(function* () {
    const { ada, write } = yield* setup;
    expect((yield* write(ada, "channels.create", { path: "new" })).applied).toBe(false);
  }).pipe(Effect.scoped),
);
