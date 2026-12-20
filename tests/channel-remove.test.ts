// Removing a channel. From legacy/tests test-k-channel-remove, less GitHub:
// the `channel_synced` refusal and the sync tables come back with sync
// (phase 5). channels.remove is page-only now, so agents get `page_only`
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
  ["private_scopes", "SELECT COUNT(*) AS n FROM private_scopes WHERE scope = 'smoke'"],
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
  yield* page.ada("access.grant", { to: "bob", scope: "smoke-test", can: ["manage"] });
  yield* page.ada("approvals.configure", { scope: "smoke-test", require: "agent-created" });
  yield* page.ada("risk.configure", { scope: "smoke-test", threshold: 0.7 });
  yield* bob("inbox.follow", { channel: "smoke-test" });

  yield* page.ada("access.setPrivate", { scope: "smoke", private: true });
  yield* page.ada("access.grant", { to: "bob", scope: "smoke", can: ["read", "post", "react", "label"] });
  yield* page.ada("access.grant", { to: "bob", scope: "smoke/", can: ["read"] });
  yield* page.ada("access.grant", { to: "carol", scope: "/", can: ["react"] });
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

/** Empty #smoke the way a member would: delete every message, settle what waits on it. */
const emptySmoke = (s: Effect.Success<typeof setup>) =>
  Effect.gen(function* () {
    const live = yield* s.db.all<{ id: string; author: string }>(
      "SELECT id, author FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL ORDER BY re IS NULL, created_at DESC",
    );
    for (const m of live) yield* (m.author === "user:bob" ? s.bob : s.ada)("remove", { id: m.id });
    yield* s.ada("tasks.needs", { id: s.t6.id, needs: [] });
  });

it.effect("who may remove a channel, and what it refuses", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    const { ada, bob, page, count, db, up, t2, t6 } = s;
    expect(codeOf(yield* ada("channels.remove", { channel: "smoke", asUser: true }))).toBe("page_only");
    expect(codeOf(yield* remove(page.bob, "smoke"))).toBe("forbidden");
    expect(codeOf(yield* remove(page.bob, "nope"))).toBe("forbidden");
    expect(codeOf(yield* remove(page.ada, "nope"))).toBe("channel_not_found");
    expect(codeOf(yield* remove(page.ada, "Bad Path"))).toBe("invalid_channel");

    const kids = yield* remove(page.ada, "kids");
    expect([kids.code, kids.message]).toEqual(["channel_has_children", expect.stringContaining("#kids/a")]);
    const full = yield* remove(page.ada, "smoke");
    const live = yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL");
    const threads = yield* count("SELECT COUNT(DISTINCT COALESCE(re, id)) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL");
    expect(full.code).toBe("channel_not_empty");
    expect(full.message).toContain(`${live} live messages in ${threads} threads`);
    expect(full.message).toContain("Delete them first");

    const messages = yield* db.all<{ id: string; author: string }>(
      "SELECT id, author FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL ORDER BY re IS NULL, created_at DESC",
    );
    for (const m of messages) yield* (m.author === "user:bob" ? bob : ada)("remove", { id: m.id });
    expect(yield* count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL")).toBe(0);
    expect(yield* count("SELECT COUNT(*) AS n FROM file_parts WHERE file_id = ?", up.id)).toBe(1);
    expect(yield* count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke' AND state NOT IN ('completed', 'failed', 'canceled')")).toBe(0);

    const dependents = yield* remove(page.ada, "smoke");
    expect([dependents.code, dependents.message]).toEqual(["task_dependents", expect.stringMatching(new RegExp(`${t6.id}.*tasks\\.needs`))]);
    yield* ada("tasks.needs", { id: t6.id, needs: [] });
    yield* db.run("UPDATE tasks SET state = 'blocked' WHERE id = ?", t2.id);
    const open = yield* remove(page.ada, "smoke");
    expect([open.code, open.message]).toEqual(["open_tasks", expect.stringMatching(new RegExp(`${t2.id}.*tasks\\.cancel`))]);
  }).pipe(Effect.scoped),
);

it.effect("removing it takes every row tied to it, and nothing of its neighbours", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    const { ada, bob, carol, page, count, db, up, t3, t5 } = s;
    yield* emptySmoke(s);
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
    yield* emptySmoke(s);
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
