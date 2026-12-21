// The page applies a write's result to its cached reads (ui/src/cache.ts)
// instead of refetching. Each case seeds a cache with real reads, applies a
// real write's result, and checks the patched cache against a fresh read.
import { expect, it } from "@effect/vitest";
import { QueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { applyWrite } from "../ui/src/cache.ts";
import { syncBoard } from "./github.ts";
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
    const summary = (r: any) => r.threads.find((t: any) => t.root.id === root.id);
    const now = summary(yield* fresh.channel());
    expect({ count: summary(cached(keys.channel)).replyCount, latest: summary(cached(keys.channel)).latestReply?.id }).toEqual({
      count: now.replyCount,
      latest: now.latestReply?.id,
    });
  }).pipe(Effect.scoped),
);

/** Cache a `tasks.list` as the page would, and say what a fresh one returns now. */
const taskList = (client: QueryClient, ada: Calls, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    client.setQueryData(["tasks.list", input], yield* ada("tasks.list", input));
    return {
      cachedIds: () => ids(client.getQueryData(["tasks.list", input]) as any[]),
      freshIds: () => Effect.map(ada("tasks.list", input), (list: any[]) => ids(list)),
    };
  });

it.effect("a task moves between task lists at once, and the sidebar's counts move with it", () =>
  Effect.gen(function* () {
    const { ada, keys, fresh, seed, write, cached, client } = yield* setup;
    const task = (yield* write(ada, "tasks.create", { channel: "dev", text: "ship it" })).result;
    expect(cached(keys.channel).threads[0].root.id).toBe(task.message.id);
    expect(ids(cached(keys.tasks))).toEqual(ids(yield* fresh.tasks()));
    expect(cached(keys.overview).tasks).toEqual((yield* fresh.overview()).tasks);
    yield* seed;
    const done = yield* taskList(client, ada, { state: "completed|failed|canceled" });
    const thread = ["read", { target: task.message.id }];
    client.setQueryData(thread, yield* ada("read", { target: task.message.id }));
    expect((yield* write(ada, "tasks.cancel", { id: task.id, reason: "not now" })).applied).toBe(true);
    expect(ids(cached(keys.tasks))).toEqual(ids(yield* fresh.tasks()));
    expect(done.cachedIds()).toEqual(yield* done.freshIds());
    expect(done.cachedIds()).toContain(task.id);
    expect(cached(thread).task).toEqual((yield* ada("read", { target: task.message.id })).task);
    expect(cached(keys.overview).tasks).toEqual((yield* fresh.overview()).tasks);
    const badge = (r: any) => r.threads.find((t: any) => t.root.id === task.message.id).root.labels;
    expect(badge(cached(keys.channel))).toEqual(badge(yield* fresh.channel()));
    yield* write(ada, "tasks.reopen", { id: task.id });
    expect(ids(cached(keys.tasks))).toEqual(ids(yield* fresh.tasks()));
    expect(done.cachedIds()).toEqual(yield* done.freshIds());
  }).pipe(Effect.scoped),
);

it.effect("approving takes a task off the waiting list, and editing its text puts it back", () =>
  Effect.gen(function* () {
    const { ada, write, client } = yield* setup;
    yield* ada("approvals.configure", { scope: "dev", require: "all" });
    const task = (yield* write(ada, "tasks.create", { channel: "dev", text: "deploy" })).result;
    const waiting = yield* taskList(client, ada, { channel: "dev", state: "open", needsApproval: true });
    expect(waiting.cachedIds()).toEqual([task.id]);
    yield* write(ada, "tasks.approve", { id: task.id, revision: task.message.revision });
    expect(waiting.cachedIds()).toEqual(yield* waiting.freshIds());
    expect(waiting.cachedIds()).toEqual([]);
    yield* write(ada, "edit", { id: task.message.id, text: "deploy, everywhere" });
    expect(waiting.cachedIds()).toEqual(yield* waiting.freshIds());
    expect(waiting.cachedIds()).toEqual([task.id]);
  }).pipe(Effect.scoped),
);

it.effect("any change in a thread moves it to the top of its channel, as the server orders them", () =>
  Effect.gen(function* () {
    const { ada, bob, root, keys, fresh, write, cached } = yield* setup;
    const second = (yield* write(ada, "post", { channel: "dev", text: "second" })).result.message;
    const order = () => Effect.map(fresh.channel(), (r: any) => r.threads.map((t: any) => t.root.id));
    const cachedOrder = () => cached(keys.channel).threads.map((t: any) => t.root.id);
    expect(cachedOrder()).toEqual(yield* order());
    yield* write(bob, "reply", { id: root.id, text: "bump" });
    expect(cachedOrder()).toEqual(yield* order());
    expect(cachedOrder()[0]).toBe(root.id);
    yield* write(bob, "react", { id: second.id, emoji: "eyes" });
    expect(cachedOrder()).toEqual(yield* order());
    expect(cachedOrder()[0]).toBe(second.id);
    yield* write(ada, "edit", { id: root.id, text: "first, again" });
    expect(cachedOrder()).toEqual(yield* order());
  }).pipe(Effect.scoped),
);

it.effect("inbox items move between tabs at once, and the unread count moves with them", () =>
  Effect.gen(function* () {
    const { bob, keys, fresh, write, client } = yield* setup;
    const tabs = [{}, { unread: true }, { snoozed: true }];
    for (const tab of tabs) client.setQueryData(["inbox.list", tab], yield* bob("inbox.list", tab));
    client.setQueryData(keys.overview, yield* fresh.overview(bob));
    const check = Effect.gen(function* () {
      for (const tab of tabs) {
        const cachedItems = (client.getQueryData(["inbox.list", tab]) as any).items;
        expect(cachedItems).toEqual((yield* bob("inbox.list", tab)).items);
      }
      expect((client.getQueryData(keys.overview) as any).unread).toBe((yield* fresh.overview(bob)).unread);
    });
    const item = (client.getQueryData(["inbox.list", {}]) as any).items[0];
    expect(item.unread).toBe(true);
    yield* write(bob, "inbox.snooze", { id: item.item, until: new Date(Date.now() + 3_600_000).toISOString() });
    yield* check;
    yield* write(bob, "inbox.unsnooze", { id: item.item });
    yield* check;
    yield* write(bob, "inbox.mark", { id: item.item });
    yield* check;
    yield* write(bob, "inbox.mark", { id: item.item, unread: true });
    yield* check;
    expect((yield* write(bob, "inbox.remove", { id: item.item })).applied).toBe(true);
    yield* check;
  }).pipe(Effect.scoped),
);

it.effect("following, a new channel and a new handle show at once", () =>
  Effect.gen(function* () {
    const { ada, root, keys, fresh, write, client, cached } = yield* setup;
    client.setQueryData(["inbox.follows", {}], yield* ada("inbox.follows", {}));
    const follows = () => {
      const f = client.getQueryData(["inbox.follows", {}]) as any;
      return { channels: f.channels.map((c: any) => c.channel).sort(), threads: f.threads.map((t: any) => t.thread).sort() };
    };
    const freshFollows = Effect.map(ada("inbox.follows", {}), (f: any) => ({
      channels: f.channels.map((c: any) => c.channel).sort(),
      threads: f.threads.map((t: any) => t.thread).sort(),
    }));
    for (const [name, input] of [
      ["inbox.follow", { channel: "dev" }],
      ["inbox.unfollow", { channel: "dev" }],
      ["inbox.unfollow", { thread: root.id }],
      ["inbox.follow", { thread: root.id }],
    ] as const) {
      expect((yield* write(ada, name, input)).applied).toBe(true);
      expect(follows()).toEqual(yield* freshFollows);
    }
    yield* write(ada, "channels.create", { path: "aaa" });
    expect(cached(keys.overview).channels.map((c: any) => c.path)).toEqual((yield* fresh.overview()).channels.map((c: any) => c.path));
    yield* write(ada, "handle.set", { handle: "ada2" });
    expect(cached(keys.overview).me).toEqual((yield* fresh.overview()).me);
  }).pipe(Effect.scoped),
);

it.effect("settings writes replace the panel's read, and privacy moves the sidebar's lock", () =>
  Effect.gen(function* () {
    const { ada, keys, fresh, write, client, cached } = yield* setup;
    const reads = [
      ["access.list", { scope: "dev" }],
      ["approvals.status", { scope: "dev" }],
      ["risk.status", { scope: "dev" }],
    ] as const;
    for (const [name, input] of reads) client.setQueryData([name, input], yield* ada(name, input));
    const same = Effect.gen(function* () {
      for (const [name, input] of reads) expect(client.getQueryData([name, input])).toEqual(yield* ada(name, input));
      const locks = (o: any) => o.channels.map((c: any) => [c.path, c.private ?? false]);
      expect(locks(cached(keys.overview))).toEqual(locks(yield* fresh.overview()));
    });
    for (const [name, input] of [
      ["access.grant", { to: "bob", scope: "dev", can: ["read", "post"] }],
      ["access.setPrivate", { scope: "dev", private: true }],
      ["access.revoke", { from: "bob", scope: "dev" }],
      ["access.setPrivate", { scope: "dev", private: false }],
      ["approvals.configure", { scope: "dev", require: "all", requireOtherApprover: true }],
      ["risk.configure", { scope: "dev", threshold: 0.7 }],
    ] as const) {
      expect((yield* write(ada, name, input)).applied).toBe(true);
      yield* same;
    }
  }).pipe(Effect.scoped),
);

it.effect("linking and unlinking a repository replace the sync list", () =>
  Effect.gen(function* () {
    const { page } = yield* syncBoard();
    const client = new QueryClient();
    client.setQueryData(["sync.list", {}], yield* page.ada("sync.list", {}));
    for (const [name, input] of [
      ["sync.link", { repo: "acme/web", channel: "dev", trustPolicy: "open" }],
      ["sync.unlink", { repo: "acme/web" }],
    ] as const) {
      const result = yield* page.ada(name, input);
      expect(applyWrite(client, name, input as never, result)).toBe(true);
      expect(client.getQueryData(["sync.list", {}])).toEqual(yield* page.ada("sync.list", {}));
    }
  }).pipe(Effect.scoped),
);

it.effect("a write the cache doesn't know is left to a refetch", () =>
  Effect.gen(function* () {
    const { ada, write } = yield* setup;
    // An upload changes no read until a message attaches it.
    expect((yield* write(ada, "files.upload", { name: "a.txt", contentType: "text/plain", base64: btoa("a") })).applied).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("deleting a channel takes it, its children and what's in them out of every cached read", () =>
  Effect.gen(function* () {
    const { ada, bob, client, keys, fresh, write, cached } = yield* setup;
    yield* ada("post", { channel: "dev/sub", text: "below, @bob" });
    yield* ada("tasks.create", { channel: "dev", text: "a task in dev" });
    yield* ada("tasks.create", { channel: "dev/sub", text: "a task under it" });
    yield* ada("tasks.create", { channel: "general", text: "a task elsewhere" });
    client.setQueryData(keys.tasks, yield* fresh.tasks());
    yield* write(ada, "tasks.createMany", { channel: "dev", tasks: [{ key: "a", text: "first step" }, { text: "second step", needs: ["a"] }] });
    expect(ids(cached(keys.tasks))).toEqual(ids(yield* fresh.tasks()));
    yield* bob("inbox.follow", { channel: "dev" });
    const follows = ["inbox.follows", {}];
    const sub = ["read", { target: "dev/sub", limit: 50 }];
    const all = ["read", { target: "dev/" }];
    client.setQueryData(keys.tasks, yield* fresh.tasks());
    client.setQueryData(keys.inbox, yield* fresh.inbox());
    client.setQueryData(keys.overview, yield* fresh.overview(bob));
    client.setQueryData(follows, yield* bob("inbox.follows", {}));
    client.setQueryData(sub, yield* ada("read", { target: "dev/sub", limit: 50 }));
    client.setQueryData(all, yield* ada("read", { target: "dev/" }));
    expect(cached(keys.overview).unread).toBeGreaterThan(0);

    const { applied } = yield* write(ada, "channels.remove", { channel: "dev" });
    expect(applied).toBe(true);
    const overview = yield* fresh.overview(bob);
    expect(cached(keys.overview)).toMatchObject({ channels: overview.channels, tasks: overview.tasks, unread: overview.unread });
    expect(ids(cached(keys.tasks))).toEqual(ids(yield* fresh.tasks()));
    expect(cached(keys.inbox).items.map((i: any) => i.item)).toEqual((yield* fresh.inbox()).items.map((i: any) => i.item));
    expect(cached(follows).channels).toEqual((yield* bob("inbox.follows", {})).channels);
    // The deleted channels' own reads are dropped: nothing shows them here.
    for (const key of [keys.channel, keys.thread, sub, all]) expect(client.getQueryData(key)).toBeUndefined();
  }).pipe(Effect.scoped),
);
