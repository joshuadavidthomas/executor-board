// Removing a channel. From master's test-k-channel-remove; the
// `channel_synced` refusal and the sync tables are in sync-board.test.ts.
// channels.remove is page-only now, so agents get `page_only`
// where legacy refused profiles with `remover_profile`.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb, type Db, type Param } from "../src/db.ts";
import { codeOf, crew, type Board } from "./harness.ts";
import { makeScoredBoard } from "./scoring.ts";

const counter = (db: Db) => (query: string, ...bindings: Param[]) => Effect.map(db.one<{ n: number }>(query, ...bindings), (r) => r.n);

/** Every table that holds rows for a channel, and how to count them for #smoke. */
const smokeRows = (up: string): [string, string][] => [
  ["channels", "SELECT COUNT(*) AS n FROM channels WHERE path = 'smoke'"],
  ["messages", "SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke'"],
  ["files", "SELECT COUNT(*) AS n FROM files WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke')"],
  ["file_parts", `SELECT COUNT(*) AS n FROM file_parts WHERE file_id = '${up}'`],
  ["tasks", "SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke'"],
  ["task_approvals", "SELECT COUNT(*) AS n FROM task_approvals WHERE task_id IN (SELECT id FROM tasks WHERE channel = 'smoke')"],
  ["task_plans", "SELECT COUNT(*) AS n FROM task_plans WHERE idempotency_key = 'plan-1'"],
  ["inbox_items", "SELECT COUNT(*) AS n FROM inbox_items WHERE channel = 'smoke'"],
  ["inbox_changes", "SELECT COUNT(*) AS n FROM inbox_changes WHERE item IN (SELECT id FROM messages WHERE channel = 'smoke')"],
  ["follows", "SELECT COUNT(*) AS n FROM follows WHERE (kind = 'channel' AND target = 'smoke') OR (kind = 'thread' AND target IN (SELECT id FROM messages WHERE channel = 'smoke'))"],
  ["message_risk", "SELECT COUNT(*) AS n FROM message_risk WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke')"],
  ["events", "SELECT COUNT(*) AS n FROM events WHERE channel = 'smoke' AND type != 'channel.removed' AND COALESCE(json_extract(payload, '$.scope'), '') != 'smoke/'"],
  ["grants", "SELECT COUNT(*) AS n FROM grants WHERE scope = 'smoke'"],
  ["private_grant", "SELECT COUNT(*) AS n FROM grants WHERE principal = 'everyone' AND scope = 'smoke' AND permission = 'none'"],
  ["risk_policies", "SELECT COUNT(*) AS n FROM risk_policies WHERE scope = 'smoke'"],
  ["approval_policies", "SELECT COUNT(*) AS n FROM approval_policies WHERE scope = 'smoke'"],
];

/** #smoke full of state, private, beside #smoke-test whose state must survive. */
const setup = Effect.gen(function* () {
  const { board } = yield* makeScoredBoard();
  const c = yield* crew(board, "ada", "bob", "carol");
  const { ada, bob, page } = c;
  yield* ada("channels.create", { path: "smoke" });
  yield* page.ada("access.grant", { to: "bob", scope: "/", can: ["task.approve"] });

  const sib = yield* ada("post", { channel: "smoke-test", text: "sibling @bob", labels: { kind: "keep" } });
  yield* bob("react", { id: sib.message.id, emoji: "eyes" });
  yield* page.ada("access.grant", { to: "bob", scope: "smoke-test", can: ["all"] });
  yield* page.ada("approvals.configure", { scope: "smoke-test", require: "agent-created" });
  yield* page.ada("risk.configure", { scope: "smoke-test", threshold: 0.7 });
  yield* bob("inbox.follow", { channel: "smoke-test" });

  yield* page.ada("access.setPrivate", { scope: "smoke", private: true });
  yield* page.ada("access.grant", { to: "bob", scope: "smoke", can: ["read", "post", "react", "label", "task.approve"] });
  yield* page.ada("access.grant", { to: "bob", scope: "smoke/", can: ["all"] });
  yield* page.ada("access.grant", { to: "carol", scope: "/", can: ["read", "post", "react", "label"] });
  yield* page.ada("approvals.configure", { scope: "smoke", require: "all" });
  yield* page.ada("approvals.configure", { scope: "smoke/", require: "agent-created" });
  yield* page.ada("risk.configure", { scope: "smoke", threshold: 0.6, scorePrivate: true });
  yield* page.ada("risk.configure", { scope: "smoke/", threshold: 0.8 });
  yield* bob("inbox.follow", { channel: "smoke" });
  yield* bob("inbox.follow", { channel: "smoke/" });

  const up = yield* ada("files.upload", { name: "notes.txt", contentType: "text/plain", base64: btoa("hello") });
  const withFile = yield* ada("post", { channel: "smoke", text: "see attached, @bob", labels: { state: "open" }, files: [up.id] });
  yield* bob("react", { id: withFile.message.id, emoji: "tada" });
  yield* bob("reply", { id: withFile.message.id, text: "thanks @ada" });
  yield* ada("inbox.follow", { thread: withFile.message.id });

  // t1 is needed by t2 (here) and t3 (smoke-test); t4 here needs t5 in smoke-test; t6 in smoke-test waits on t2.
  const t1 = yield* ada("tasks.create", { channel: "smoke", text: "first" });
  const t2 = yield* ada("tasks.create", { channel: "smoke", text: "second", needs: [t1.id] });
  const t5 = yield* ada("tasks.create", { channel: "smoke-test", text: "elsewhere" });
  const t3 = yield* ada("tasks.create", { channel: "smoke-test", text: "after first", needs: [t1.id] });
  yield* ada("tasks.create", { channel: "smoke", text: "needs elsewhere", needs: [t5.id] });
  const t6 = yield* ada("tasks.create", { channel: "smoke-test", text: "after second", needs: [t2.id] });
  const plan = yield* ada("tasks.createMany", { channel: "smoke", idempotencyKey: "plan-1", tasks: [{ key: "a", text: "planned" }] });
  expect((yield* page.bob("tasks.approve", { id: t1.id })).approval.by.handle).toBe("bob");
  const c1 = yield* ada("tasks.claim", { id: t1.id });
  yield* ada("tasks.complete", { id: t1.id, claim: c1.claim.claim, result: "done" });

  yield* ada("channels.create", { path: "kids" });
  yield* ada("channels.create", { path: "kids/a" });
  const db = makeDb(board.sql);
  return { board, db, count: counter(db), ...c, up, plan, t2, t3, t5, t6 };
});

const remove = (calls: (name: string, args?: Record<string, unknown>) => Effect.Effect<any>, channel: string) => calls("channels.remove", { channel });

/** Settle what protects #smoke: t6 in #smoke-test waits on t2 here. Its messages and open tasks stay, and go with it. */
const settleSmoke = (s: Effect.Success<typeof setup>) => s.ada("tasks.needs", { id: s.t6.id, needs: [] });

it.effect("who may remove a channel, what goes with it, and what protects it", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    const { ada, bob, carol, page, count, t2, t6 } = s;
    expect(codeOf(yield* ada("channels.remove", { channel: "smoke", asUser: true }))).toBe("page_only");
    expect(codeOf(yield* remove(page.bob, "smoke"))).toBe("forbidden");
    expect(codeOf(yield* remove(page.bob, "nope"))).toBe("forbidden");
    expect(codeOf(yield* remove(page.ada, "nope"))).toBe("channel_not_found");
    expect(codeOf(yield* remove(page.ada, "Bad Path"))).toBe("invalid_channel");
    expect(codeOf(yield* bob("channels.removal", { channel: "smoke" }))).toBe("forbidden");
    expect(codeOf(yield* ada("channels.removal", { channel: "nope" }))).toBe("channel_not_found");

    // What goes: live messages and open tasks too, with a count of each.
    const live = yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL");
    const roots = yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL AND re IS NULL");
    const tasks = yield* count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke'");
    const open = yield* count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke' AND state NOT IN ('completed', 'failed', 'canceled')");
    expect(live).toBeGreaterThan(0);
    expect(open).toBeGreaterThan(0);
    const plan = yield* ada("channels.removal", { channel: "smoke" });
    expect(plan).toMatchObject({ path: "smoke", children: [], threads: roots, messages: live, tasks, openTasks: open, files: 1 });

    // What protects it: t6 in #smoke-test waits on unfinished t2 here.
    expect(plan.protected).toEqual([{ code: "task_dependents", message: expect.stringMatching(new RegExp(`${t6.id}.*tasks\\.needs`)) }]);
    const refused = yield* remove(page.ada, "smoke");
    expect([refused.code, refused.message]).toEqual(["task_dependents", plan.protected[0].message]);
    yield* ada("tasks.needs", { id: t6.id, needs: [] });
    expect((yield* ada("channels.removal", { channel: "smoke" })).protected).toEqual([]);
    expect(yield* count("SELECT COUNT(*) AS n FROM tasks WHERE id = ? AND state NOT IN ('completed', 'failed', 'canceled')", t2.id)).toBe(1);

    // Channels under it go too, when you manage each of them; one you don't protects it.
    yield* ada("channels.create", { path: "kids/b" });
    yield* ada("post", { channel: "kids/a", text: "in a child" });
    yield* page.ada("access.grant", { to: "carol", scope: "kids", can: ["manage"] });
    yield* page.ada("access.setPrivate", { scope: "kids/b", private: true });
    const carols = yield* carol("channels.removal", { channel: "kids" });
    expect(carols.children).toEqual(["kids/a", "kids/b"]);
    expect(carols.protected).toEqual([{ code: "channel_has_children", message: expect.stringContaining("#kids/a and 1 private channel") }]);
    expect(carols.protected[0].message).not.toContain("kids/b");
    expect(codeOf(yield* remove(page.carol, "kids"))).toBe("channel_has_children");
    const kids = yield* ada("channels.removal", { channel: "kids" });
    expect(kids).toMatchObject({ children: ["kids/a", "kids/b"], threads: 1, messages: 1, protected: [] });
    const gone = yield* remove(page.ada, "kids");
    expect(gone).toMatchObject({ path: "kids", channels: ["kids", "kids/a", "kids/b"], removed: { threads: 1, messages: 1 } });
    expect(yield* count("SELECT COUNT(*) AS n FROM channels WHERE path = 'kids' OR path LIKE 'kids/%'")).toBe(0);
    const removedEvents = (yield* ada("events", { after: "cur_0", types: ["channel.removed"] })).events.map((e: any) => e.channel);
    expect(removedEvents).toEqual(["kids/b", "kids/a", "kids"]);
  }).pipe(Effect.scoped),
);

it.effect("removing it takes every row tied to it, and nothing of its neighbours", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    const { ada, bob, carol, page, count, db, up, t3, t5 } = s;
    yield* settleSmoke(s);
    const sibling = (q: string) => count(q.replace("CH", "'smoke-test'"));
    const siblingQueries = [
      "SELECT COUNT(*) AS n FROM messages WHERE channel = CH",
      "SELECT COUNT(*) AS n FROM tasks WHERE channel = CH",
      "SELECT COUNT(*) AS n FROM labels WHERE message_id IN (SELECT id FROM messages WHERE channel = CH)",
      "SELECT COUNT(*) AS n FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel = CH)",
      "SELECT COUNT(*) AS n FROM mentions WHERE message_id IN (SELECT id FROM messages WHERE channel = CH)",
      "SELECT COUNT(*) AS n FROM events WHERE channel = CH",
      "SELECT COUNT(*) AS n FROM inbox_items WHERE channel = CH",
    ];
    const before = yield* Effect.forEach(siblingQueries, sibling);
    const t3Needs = yield* count("SELECT COUNT(*) AS n FROM task_needs WHERE task_id = ?", t3.id);
    const messages = yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke'");
    const tasks = yield* count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke'");
    const rows = smokeRows(up.id);
    const had = yield* Effect.forEach(rows, ([name, q]) => Effect.map(count(q), (n) => [name, n] as const));
    expect(had.filter(([, n]) => n === 0).map(([name]) => name)).toEqual([]);

    const done = yield* remove(page.ada, "smoke");
    expect(done).toMatchObject({ path: "smoke", removed: { messages, tasks, files: 1 } });
    expect(done.removed.threads).toBeGreaterThan(0);
    expect(done.cursor).toMatch(/^cur_/);
    const left = yield* Effect.forEach(rows, ([name, q]) => Effect.map(count(q), (n) => [name, n] as const));
    expect(left.filter(([, n]) => n > 0)).toEqual([]);
    expect(codeOf(yield* ada("files.download", { id: up.id }))).toBe("file_not_found");

    // What stays: subtree and `/` scopes, and #smoke-test whole.
    expect(yield* count("SELECT COUNT(*) AS n FROM grants WHERE principal = 'user:bob' AND scope = 'smoke/'")).toBe(1);
    expect(yield* count("SELECT COUNT(*) AS n FROM grants WHERE scope = '/'")).toBeGreaterThanOrEqual(2);
    expect(yield* count("SELECT COUNT(*) AS n FROM risk_policies WHERE scope = 'smoke/'")).toBe(1);
    expect(yield* count("SELECT COUNT(*) AS n FROM approval_policies WHERE scope = 'smoke/'")).toBe(1);
    expect(yield* count("SELECT COUNT(*) AS n FROM follows WHERE kind = 'channel' AND target = 'smoke/'")).toBe(1);
    expect(yield* Effect.forEach(siblingQueries, sibling)).toEqual(before);
    for (const table of ["grants", "approval_policies", "risk_policies"]) {
      expect(yield* count(`SELECT COUNT(*) AS n FROM ${table} WHERE scope = 'smoke-test'`)).toBe(1);
    }
    expect(yield* count("SELECT COUNT(*) AS n FROM follows WHERE kind = 'channel' AND target = 'smoke-test'")).toBe(1);
    expect(yield* count("SELECT COUNT(*) AS n FROM task_needs WHERE task_id = ?", t3.id)).toBe(t3Needs - 1);
    expect(yield* count("SELECT COUNT(*) AS n FROM tasks WHERE id = ?", t5.id)).toBe(1);
    expect((yield* ada("tasks.list", { channel: "smoke-test", state: "all" })).length).toBe(before[1]);

    // The event, and where #smoke no longer shows.
    const ev = (yield* ada("events", { after: "cur_0", types: ["channel.removed"] })).events;
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor: { handle: "ada" }, channel: "smoke", payload: { path: "smoke", messages }, cursor: done.cursor });
    const log = (yield* ada("events", { after: "cur_0", channel: "smoke", limit: 200 })).events;
    expect(log.every((e: any) => e.type === "channel.removed" || e.payload.scope === "smoke/")).toBe(true);
    expect(log.some((e: any) => e.type === "access.granted" && e.payload.scope === "smoke/")).toBe(true);
    const carols = (yield* carol("events", { after: "cur_0", channel: "smoke", limit: 200 })).events;
    expect(carols.every((e: any) => e.type === "channel.removed" || e.payload.scope === "smoke/")).toBe(true);
    const paths = (yield* ada("channels.list", {})).map((c: { path: string }) => c.path);
    expect(paths).not.toContain("smoke");
    expect(paths).toContain("smoke-test");
    expect((yield* ada("overview", {})).channels.some((c: { path: string }) => c.path === "smoke")).toBe(false);
    const inboxes = [...(yield* bob("inbox.list", {})).items, ...(yield* ada("inbox.list", {})).items].map((i: { channel: string }) => i.channel);
    expect(inboxes).not.toContain("smoke");
    expect(inboxes).toContain("smoke-test");
    expect((yield* ada("read", { target: "smoke" })).threads).toEqual([]);
    expect(codeOf(yield* remove(page.ada, "smoke"))).toBe("channel_not_found");
    void db;
  }).pipe(Effect.scoped),
);

it.effect("a member who manages one channel removes it; the path starts clean when made again", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    const { ada, bob, carol, page, count, plan } = s;
    yield* settleSmoke(s);
    yield* remove(page.ada, "smoke");

    yield* ada("channels.create", { path: "solo" });
    yield* page.ada("access.grant", { to: "carol", scope: "solo", can: ["manage"] });
    expect(codeOf(yield* remove(page.carol, "smoke-test"))).toBe("forbidden");
    expect((yield* remove(page.carol, "solo")).path).toBe("solo");
    expect(yield* count("SELECT COUNT(*) AS n FROM grants WHERE scope = 'solo'")).toBe(0);

    const again = yield* bob("channels.create", { path: "smoke" });
    expect(again).toMatchObject({ path: "smoke", threads: 0 });
    expect(again.private).toBeUndefined();
    expect(yield* count("SELECT COUNT(*) AS n FROM channels WHERE path = 'smoke' AND created_by = 'user:bob'")).toBe(1);
    expect((yield* ada("approvals.status", { scope: "smoke" })).policyScope).toBe("smoke/");
    expect(yield* ada("tasks.list", { channel: "smoke", state: "all" })).toEqual([]);
    expect((yield* carol("read", { target: "smoke" })).threads).toEqual([]);
    yield* bob("post", { channel: "smoke", text: "fresh start" });
    const threads = () => Effect.map(ada("channels.list", {}), (cs) => cs.find((c: { path: string }) => c.path === "smoke")?.threads);
    expect(yield* threads()).toBe(1);
    const retried = yield* ada("tasks.createMany", { channel: "smoke", idempotencyKey: "plan-1", tasks: [{ key: "a", text: "planned again" }] });
    expect(retried).toHaveLength(1);
    expect(retried[0].id).not.toBe(plan[0].id);
    expect(yield* threads()).toBe(2);
  }).pipe(Effect.scoped),
);
