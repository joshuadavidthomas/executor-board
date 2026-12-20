// K. Removing a channel: ada (admin), bob (a member), carol (manages one channel), GitHub and Clef mocked.
import { fakeClassifier, makeBoard, run, check, isErr, summary } from "./harness.mts";
import * as A from "../src/access-tools.ts";
import * as F from "../src/files.ts";
import * as I from "../src/inbox.ts";
import * as P from "../src/approval-tools.ts";
import * as R from "../src/risk-tools.ts";
import * as T from "../src/tasks.ts";
import * as Y from "../src/sync.ts";
import * as Tools from "../src/tools.ts";
import { applyDelivery, deliverOutbound } from "../src/sync.ts";
import { removeChannel } from "../src/channel-remove.ts";

const { db, sql, ctxFor } = makeBoard();
const base = ctxFor("ada", "ada");
const { linked } = fakeClassifier(base);
const ada = linked(base);
const [bob, carol] = ["bob", "carol"].map((h) => linked(ctxFor(h, h)));
const remove = (ctx: any, channel: string, as?: string) => run(removeChannel, ctx, { channel, ...(as ? { as } : {}) });
const count = (q: string, ...b: any[]) => (db.prepare(q).get(...b) as any).n as number;

await run(Tools.createChannel, ada, { path: "smoke" }); // ada's first write makes her the admin
await run(Tools.post, bob, { channel: "general", text: "hi" });
await run(Tools.post, carol, { channel: "general", text: "hi" });
await run(A.grant, ada, { to: "bob", scope: "/", can: ["task.approve"] });

// A sibling whose name shares the prefix, and its own state, which must survive.
const sib = await run(Tools.post, ada, { channel: "smoke-test", text: "sibling @bob", labels: { kind: "keep" } });
await run(Tools.react, bob, { id: sib.message.id, emoji: "eyes" });
await run(A.grant, ada, { to: "bob", scope: "smoke-test", can: ["manage"] });
await run(P.configure, ada, { scope: "smoke-test", require: "agent-created" });
await run(R.configure, ada, { scope: "smoke-test", threshold: 0.7 });
await run(I.follow, bob, { channel: "smoke-test" });

// Scopes over smoke: exact (to go) and subtree and "/" (to stay).
await run(A.setPrivate, ada, { scope: "smoke", private: true });
await run(A.grant, ada, { to: "bob", scope: "smoke", can: ["read", "post", "react", "label"] });
await run(A.grant, ada, { to: "bob", scope: "smoke/", can: ["read"] });
await run(A.grant, ada, { to: "carol", scope: "/", can: ["react"] });
await run(P.configure, ada, { scope: "smoke", require: "all" });
await run(P.configure, ada, { scope: "smoke/", require: "agent-created" });
await run(R.configure, ada, { scope: "smoke", threshold: 0.6, scorePrivate: true });
await run(R.configure, ada, { scope: "smoke/", threshold: 0.8 });
await run(I.follow, bob, { channel: "smoke" });
await run(I.follow, bob, { channel: "smoke/" });

// Messages in smoke with labels, reactions, mentions, a file and inbox items.
const up = await run(F.upload, ada, { name: "notes.txt", contentType: "text/plain", base64: Buffer.from("hello").toString("base64") });
const withFile = await run(Tools.post, ada, { channel: "smoke", text: "see attached, @bob", labels: { state: "open" }, files: [up.id] });
await run(Tools.react, bob, { id: withFile.message.id, emoji: "tada" });
const bobReply = await run(Tools.reply, bob, { id: withFile.message.id, text: "thanks @ada" });
await run(I.follow, ada, { thread: withFile.message.id });

// Tasks: t1 needed by t2 (here) and by t3 (in smoke-test); t4 here needs t5 in smoke-test; t6 in smoke-test waits on t2.
const t1 = await run(T.create, ada, { channel: "smoke", text: "first" });
const t2 = await run(T.create, ada, { channel: "smoke", text: "second", needs: [t1.id] });
const t5 = await run(T.create, ada, { channel: "smoke-test", text: "elsewhere" });
const t3 = await run(T.create, ada, { channel: "smoke-test", text: "after first", needs: [t1.id] });
const t4 = await run(T.create, ada, { channel: "smoke", text: "needs elsewhere", needs: [t5.id] });
const t6 = await run(T.create, ada, { channel: "smoke-test", text: "after second", needs: [t2.id] });
const plan = await run(T.createMany, ada, { channel: "smoke", idempotencyKey: "plan-1", tasks: [{ key: "a", text: "planned" }] });
check("setup: tasks made", [t1, t2, t3, t4, t5, t6].every((t) => typeof t.id === "string") && plan.length === 1, plan);
const approved = await run(T.approve, bob, { id: t1.id });
check("setup: bob approves t1 (smoke requires all)", approved.approval?.by?.handle === "bob", approved);
const c1 = await run(T.claim, ada, { id: t1.id });
await run(T.complete, ada, { id: t1.id, claim: c1.claim.claim, result: "done" });

// GitHub: acme/web syncs into smoke; an issue arrives, ada replies, and it goes out.
await run(Y.link, ada, { repo: "acme/web", channel: "smoke", sendReplies: true });
const repository = { full_name: "acme/web" };
const deliver = (event: string, payload: any) => sql.transaction((s: any) => applyDelivery(s, event, { repository, ...payload }));
const issue = { number: 7, title: "Bug", body: "broken", html_url: "https://github.com/acme/web/issues/7", user: { id: 1, login: "octo" }, author_association: "COLLABORATOR", state: "open" };
const [issueRoot] = deliver("issues", { action: "opened", issue });
const toGitHub = await run(Tools.reply, ada, { id: issueRoot.id, text: "on it" });
await deliverOutbound(ada as any, toGitHub.message.id);
check("setup: the reply has a GitHub copy and an outbox row",
  count("SELECT COUNT(*) AS n FROM sync_copies WHERE message_id = ?", toGitHub.message.id) === 1 &&
  count("SELECT COUNT(*) AS n FROM sync_outbox WHERE message_id = ?", toGitHub.message.id) === 1);
check("setup: risk rows exist for smoke", count("SELECT COUNT(*) AS n FROM message_risk WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke')") > 0);
check("setup: bob has smoke in his inbox", count("SELECT COUNT(*) AS n FROM inbox_items WHERE channel = 'smoke' AND actor = 'executor:bob'") > 0 || count("SELECT COUNT(*) AS n FROM inbox_items WHERE channel = 'smoke'") > 0);

// Children: kids has kids/a under it.
await run(Tools.createChannel, ada, { path: "kids" });
await run(Tools.createChannel, ada, { path: "kids/a" });

console.log("70. who may remove a channel");
check("as a profile: remover_profile", isErr(await remove(ada, "smoke", "cleaner"), "remover_profile"));
check("without manage: forbidden", isErr(await remove(bob, "smoke"), "forbidden"));
check("without manage, a missing channel is forbidden too, not channel_not_found", isErr(await remove(bob, "nope"), "forbidden"));
check("a channel that doesn't exist: channel_not_found", isErr(await remove(ada, "nope"), "channel_not_found"));
check("an invalid path: invalid_channel", isErr(await remove(ada, "Bad Path"), "invalid_channel"));

console.log("71. refusals");
const kids = await remove(ada, "kids");
check("channels under it: channel_has_children, naming them", isErr(kids, "channel_has_children") && kids.includes("#kids/a"), kids);
// No member can delete a GitHub user's message; the issue is deleted on GitHub's side while the repo is linked.
deliver("issues", { action: "deleted", issue });
const synced = await remove(ada, "smoke");
check("a repository syncs into it: channel_synced, naming it and saying unlink", isErr(synced, "channel_synced") && synced.includes("acme/web") && synced.includes("sync.unlink"), synced);
await run(Y.unlink, ada, { repo: "acme/web" });
check("setup: the issue's root is deleted on GitHub's side", count("SELECT COUNT(*) AS n FROM messages WHERE id = ? AND deleted_at IS NOT NULL", issueRoot.id) === 1);
const full = await remove(ada, "smoke");
const live = count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL");
const liveThreads = count("SELECT COUNT(DISTINCT COALESCE(re, id)) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL");
check("live messages: channel_not_empty, with counts and what to do", isErr(full, "channel_not_empty") && full.includes(`${live} live messages in ${liveThreads} threads`) && full.includes("Delete them first"), full);

// Delete every message here, each by its author.
for (const m of db.prepare("SELECT id, author FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL ORDER BY re IS NULL, created_at DESC").all() as any[]) {
  const who = m.author === "executor:bob" ? bob : ada;
  const r = await run(Tools.remove, who, { id: m.id });
  if (typeof r === "string") console.log("  (remove failed)", m.id, r);
}
check("every message in smoke is deleted", count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke' AND deleted_at IS NULL") === 0);
check("the deleted message's file is still stored", count("SELECT COUNT(*) AS n FROM files WHERE id = ?", up.id) === 1 && count("SELECT COUNT(*) AS n FROM file_parts WHERE file_id = ?", up.id) === 1);
check("deleting roots finished every task here", count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke' AND state NOT IN ('completed', 'failed', 'canceled')") === 0);

const dependents = await remove(ada, "smoke");
check("an open task elsewhere waits on a canceled one here: task_dependents", isErr(dependents, "task_dependents") && dependents.includes(t6.id) && dependents.includes("tasks.needs"), dependents);
await run(T.needs, ada, { id: t6.id, needs: [] });

db.prepare("UPDATE tasks SET state = 'blocked' WHERE id = ?").run(t2.id);
const open = await remove(ada, "smoke");
check("a task here that isn't finished: open_tasks, naming it", isErr(open, "open_tasks") && open.includes(t2.id) && open.includes("tasks.cancel"), open);
db.prepare("UPDATE tasks SET state = 'canceled' WHERE id = ?").run(t2.id);

console.log("72. removing it");
const before = {
  siblingMessages: count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke-test'"),
  siblingTasks: count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke-test'"),
  siblingLabels: count("SELECT COUNT(*) AS n FROM labels WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke-test')"),
  siblingReactions: count("SELECT COUNT(*) AS n FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke-test')"),
  siblingMentions: count("SELECT COUNT(*) AS n FROM mentions WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke-test')"),
  siblingEvents: count("SELECT COUNT(*) AS n FROM events WHERE channel = 'smoke-test'"),
  siblingInbox: count("SELECT COUNT(*) AS n FROM inbox_items WHERE channel = 'smoke-test'"),
  t3Needs: count("SELECT COUNT(*) AS n FROM task_needs WHERE task_id = ?", t3.id),
};
const smokeIds = (db.prepare("SELECT id FROM messages WHERE channel = 'smoke'").all() as any[]).map((r) => r.id);
const smokeTasks = (db.prepare("SELECT id FROM tasks WHERE channel = 'smoke'").all() as any[]).map((r) => r.id);
const ids = JSON.stringify(smokeIds), taskIds = JSON.stringify(smokeTasks);

const inIds = "IN (SELECT value FROM json_each(?))";
const empty: [string, string, string][] = [
  ["channels", "SELECT COUNT(*) AS n FROM channels WHERE path = 'smoke'", ""],
  ["messages", "SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke'", ""],
  ["labels", `SELECT COUNT(*) AS n FROM labels WHERE message_id ${inIds}`, ids],
  ["reactions", `SELECT COUNT(*) AS n FROM reactions WHERE message_id ${inIds}`, ids],
  ["mentions", `SELECT COUNT(*) AS n FROM mentions WHERE message_id ${inIds}`, ids],
  ["files", `SELECT COUNT(*) AS n FROM files WHERE message_id ${inIds}`, ids],
  ["file_parts", `SELECT COUNT(*) AS n FROM file_parts WHERE file_id = '${up.id}'`, ""],
  ["tasks", "SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke'", ""],
  ["task_needs (either side)", `SELECT COUNT(*) AS n FROM task_needs WHERE task_id ${inIds} OR needs_id IN (SELECT value FROM json_each(?2))`, taskIds],
  ["task_approvals", `SELECT COUNT(*) AS n FROM task_approvals WHERE task_id ${inIds}`, taskIds],
  ["task_plans", `SELECT COUNT(*) AS n FROM task_plans WHERE idempotency_key = 'plan-1'`, ""],
  ["inbox_items", "SELECT COUNT(*) AS n FROM inbox_items WHERE channel = 'smoke'", ""],
  ["inbox_changes", `SELECT COUNT(*) AS n FROM inbox_changes WHERE item ${inIds}`, ids],
  ["follows of the channel and its threads", `SELECT COUNT(*) AS n FROM follows WHERE (kind = 'channel' AND target = 'smoke') OR (kind = 'thread' AND target ${inIds})`, ids],
  ["sync_copies", `SELECT COUNT(*) AS n FROM sync_copies WHERE message_id ${inIds}`, ids],
  ["sync_outbox", `SELECT COUNT(*) AS n FROM sync_outbox WHERE message_id ${inIds}`, ids],
  ["message_risk", `SELECT COUNT(*) AS n FROM message_risk WHERE message_id ${inIds}`, ids],
  ["events but channel.removed and subtree-scope changes", "SELECT COUNT(*) AS n FROM events WHERE channel = 'smoke' AND type != 'channel.removed' AND COALESCE(json_extract(payload, '$.scope'), '') != 'smoke/'", ""],
  ["grants on smoke", "SELECT COUNT(*) AS n FROM grants WHERE scope = 'smoke'", ""],
  ["private_scopes on smoke", "SELECT COUNT(*) AS n FROM private_scopes WHERE scope = 'smoke'", ""],
  ["risk_policies on smoke", "SELECT COUNT(*) AS n FROM risk_policies WHERE scope = 'smoke'", ""],
  ["approval_policies on smoke", "SELECT COUNT(*) AS n FROM approval_policies WHERE scope = 'smoke'", ""],
];
const countOf = (q: string, b: string) => (b ? (db.prepare(q).get(b) as any).n : count(q)) as number;
const had = empty.filter(([, q, b]) => countOf(q, b) > 0).map(([name]) => name);
// A tombstone already clears its labels, reactions and mentions; every other table holds rows for smoke now.
const tombstoned = ["labels", "reactions", "mentions"];
check("before removing, every other table holds rows for smoke", empty.every(([name]) => tombstoned.includes(name) || had.includes(name)), empty.map(([n]) => n).filter((n) => !had.includes(n)));
const done = await remove(ada, "smoke");
check("ada removes smoke", typeof done === "object" && done.path === "smoke" && done.removed.messages === smokeIds.length && done.removed.tasks === smokeTasks.length && done.removed.files === 1 && done.removed.threads > 0 && done.cursor.startsWith("cur_"), done);
for (const [name, q, b] of empty) {
  const n = countOf(q, b);
  check(`${name}: nothing left for smoke`, n === 0, n);
}

console.log("73. what stays");
check("subtree and / grants stay", count("SELECT COUNT(*) AS n FROM grants WHERE principal = 'executor:bob' AND scope = 'smoke/'") === 1 && count("SELECT COUNT(*) AS n FROM grants WHERE scope = '/'") >= 3);
check("subtree risk and approval policies stay", count("SELECT COUNT(*) AS n FROM risk_policies WHERE scope = 'smoke/'") === 1 && count("SELECT COUNT(*) AS n FROM approval_policies WHERE scope = 'smoke/'") === 1);
check("bob's subtree follow stays", count("SELECT COUNT(*) AS n FROM follows WHERE kind = 'channel' AND target = 'smoke/'") === 1);
check("smoke-test is untouched: messages, tasks, labels, reactions, mentions, events, inbox",
  before.siblingMessages === count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'smoke-test'") &&
  before.siblingTasks === count("SELECT COUNT(*) AS n FROM tasks WHERE channel = 'smoke-test'") &&
  before.siblingLabels === count("SELECT COUNT(*) AS n FROM labels WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke-test')") &&
  before.siblingReactions === count("SELECT COUNT(*) AS n FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke-test')") &&
  before.siblingMentions === count("SELECT COUNT(*) AS n FROM mentions WHERE message_id IN (SELECT id FROM messages WHERE channel = 'smoke-test')") &&
  before.siblingEvents === count("SELECT COUNT(*) AS n FROM events WHERE channel = 'smoke-test'") &&
  before.siblingInbox === count("SELECT COUNT(*) AS n FROM inbox_items WHERE channel = 'smoke-test'"), before);
check("and its grants, policies and follows",
  count("SELECT COUNT(*) AS n FROM grants WHERE scope = 'smoke-test'") === 1 &&
  count("SELECT COUNT(*) AS n FROM approval_policies WHERE scope = 'smoke-test'") === 1 &&
  count("SELECT COUNT(*) AS n FROM risk_policies WHERE scope = 'smoke-test'") === 1 &&
  count("SELECT COUNT(*) AS n FROM follows WHERE kind = 'channel' AND target = 'smoke-test'") === 1);
check("t3 in smoke-test lost only its need on t1", count("SELECT COUNT(*) AS n FROM task_needs WHERE task_id = ?", t3.id) === before.t3Needs - 1);
check("t5 in smoke-test, which t4 needed, is still there", count("SELECT COUNT(*) AS n FROM tasks WHERE id = ?", t5.id) === 1);
check("other channels' tasks still list", (await run(T.list, ada, { channel: "smoke-test", state: "all" })).length === before.siblingTasks);

console.log("74. the event, and where it no longer shows");
const ev = (await run(Tools.events, ada, { after: "cur_0", types: ["channel.removed"] })).events;
check("channel.removed is logged once, by ada, on the channel, with counts", ev.length === 1 && ev[0].actor.handle === "ada" && ev[0].channel === "smoke" && ev[0].payload.path === "smoke" && ev[0].payload.messages === smokeIds.length && ev[0].cursor === done.cursor, ev);
const left = (await run(Tools.events, ada, { after: "cur_0", channel: "smoke", limit: 200 })).events;
check("smoke's log keeps only subtree-scope changes and channel.removed", left.every((e: any) => e.type === "channel.removed" || e.payload.scope === "smoke/") && left.some((e: any) => e.type === "access.granted" && e.payload.scope === "smoke/"), left.map((e: any) => [e.type, e.payload.scope]));
const carolEvents = (await run(Tools.events, carol, { after: "cur_0", channel: "smoke", limit: 200 })).events;
check("carol, who couldn't read private smoke, sees none of its messages, tasks, grants or links now", carolEvents.every((e: any) => e.type === "channel.removed" || e.payload.scope === "smoke/"), carolEvents.map((e: any) => e.type));
check("channels.list no longer shows it", !(await run(Tools.listChannels, ada, {})).some((c: any) => c.path === "smoke"));
check("but shows smoke-test", (await run(Tools.listChannels, ada, {})).some((c: any) => c.path === "smoke-test"));
check("overview no longer shows it", !(await run(Tools.overview, ada, {})).channels.some((c: any) => c.path === "smoke"));
const inboxes = [...(await run(I.list, bob, {})).items, ...(await run(I.list, ada, {})).items];
check("neither inbox shows it", !inboxes.some((i: any) => i.channel === "smoke") && inboxes.some((i: any) => i.channel === "smoke-test"), inboxes.map((i: any) => i.channel));
check("reading it finds no threads", (await run(Tools.read, ada, { target: "smoke" })).threads?.length === 0);
check("the deleted message's file is gone for its uploader too", isErr(await run(F.download, ada, { id: up.id }), "file_not_found"));
check("removing it again: channel_not_found", isErr(await remove(ada, "smoke"), "channel_not_found"));

console.log("75. a member with manage on exactly one channel");
await run(Tools.createChannel, ada, { path: "solo" });
await run(A.grant, ada, { to: "carol", scope: "solo", can: ["manage"] });
check("carol can't remove smoke-test", isErr(await remove(carol, "smoke-test"), "forbidden"));
check("carol removes solo", (await remove(carol, "solo")).path === "solo");
check("her grant on solo went with it", count("SELECT COUNT(*) AS n FROM grants WHERE scope = 'solo'") === 0);

console.log("76. creating it again starts clean");
const again = await run(Tools.createChannel, bob, { path: "smoke" });
check("bob creates smoke again: public, no threads", again.path === "smoke" && again.threads === 0 && again.private === undefined, again);
check("bob is its creator now", count("SELECT COUNT(*) AS n FROM channels WHERE path = 'smoke' AND created_by = 'executor:bob'") === 1 || (db.prepare("SELECT created_by FROM channels WHERE path = 'smoke'").get() as any).created_by.endsWith("bob"));
check("its approval policy is the subtree's, not the old exact one", (await run(P.status, ada, { scope: "smoke" })).policyScope === "smoke/");
check("no tasks there", (await run(T.list, ada, { channel: "smoke", state: "all" })).length === 0);
check("carol, a member, reads it now that it isn't private", (await run(Tools.read, carol, { target: "smoke" })).threads?.length === 0);
const fresh = await run(Tools.post, bob, { channel: "smoke", text: "fresh start" });
check("posting in it works", typeof fresh.message?.id === "string", fresh);
check("it has one thread", (await run(Tools.listChannels, ada, {})).find((c: any) => c.path === "smoke")?.threads === 1);
const retried = await run(T.createMany, ada, { channel: "smoke", idempotencyKey: "plan-1", tasks: [{ key: "a", text: "planned again" }] });
check("the old plan's idempotency key makes a new plan instead of failing", retried.length === 1 && retried[0].channel === "smoke" && retried[0].id !== plan[0].id, retried);
check("its thread count includes only the new threads", (await run(Tools.listChannels, ada, {})).find((c: any) => c.path === "smoke")?.threads === 2);

summary("test-k-channel-remove");
