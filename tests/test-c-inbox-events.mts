// C. Inbox and events correctness, with ada (admin) and bob, and a private channel "secret".
import { makeBoard, run, check, isErr, summary } from "./harness.mts";
import * as Tools from "../src/tools.ts";
import * as I from "../src/inbox.ts";
import * as T from "../src/tasks.ts";
import * as A from "../src/access-tools.ts";

const { db, ctxFor } = makeBoard();
const ada = ctxFor("ada", "ada"), bob = ctxFor("bob", "bob");
await run(Tools.createChannel, ada, { path: "general" });
await run(Tools.createChannel, bob, { path: "general" });
await run(Tools.createChannel, ada, { path: "secret", private: true });
await run(A.grant, ada, { to: "bob", scope: "secret", can: ["read", "post"] });
// Tasks take their own permissions; ada made general, so bob needs a grant to make and assign tasks there.
await run(A.grant, ada, { to: "bob", scope: "general", can: ["task.create", "task.assign"] });
const item = async (ctx: any, id: string) => (await run(I.list, ctx, { limit: 500 })).items.find((i: any) => i.item === id);

console.log("19. mark unread");
const th = await run(Tools.post, ada, { channel: "general", text: "thread" });
const early = await run(Tools.reply, ada, { id: th.message.id, text: "early reply" });
await run(I.follow, bob, { thread: th.message.id });
const late = await run(Tools.reply, ada, { id: th.message.id, text: "late reply, @bob" });
await run(I.mark, bob, { id: th.message.id });
check("marked read", (await item(bob, th.message.id)).unread === false);
const m1 = await run(I.mark, bob, { id: early.message.id, unread: true });
check("unread from a message before the item arrived counts it", m1.unreadCount === 2 && m1.unread === true, m1);
const task = await run(T.create, ada, { channel: "general", text: "for bob/w", for: "w" }); // assigned to ada's profile
const tsk = await run(T.create, bob, { channel: "general", text: "bob's task", for: "w" });
const bw = ctxFor("bob", "bob");
const wItem = (await run(I.list, bw, { as: "w" })).items.find((i: any) => i.item === tsk.id);
check("an assigned task arrives as unreadTask assigned", wItem?.unreadTask === "assigned", wItem);
await run(I.mark, bw, { id: tsk.id, as: "w" });
check("reading clears it", (await run(I.list, bw, { as: "w" })).items.find((i: any) => i.item === tsk.id).unreadTask === undefined);
const back = await run(I.mark, bw, { id: tsk.id, unread: true, as: "w" });
check("mark unread on a task's root brings the task back", back.unreadTask === "assigned" && back.unread === true, back);
void task;

console.log("20. added items count only themselves");
const t2 = await run(Tools.post, ada, { channel: "general", text: "another" });
const r2 = await run(Tools.reply, ada, { id: t2.message.id, text: "a reply to keep" });
await run(I.add, bob, { id: r2.message.id });
await run(Tools.reply, ada, { id: t2.message.id, text: "later reply" });
check("an added reply doesn't count later thread messages", (await item(bob, r2.message.id)).unreadCount === 0);
const mu = await run(I.mark, bob, { id: r2.message.id, unread: true });
check("marked unread, it counts itself alone", mu.unreadCount === 1, mu);
const t3 = await run(Tools.post, ada, { channel: "general", text: "add me" });
await run(I.add, bob, { id: t3.message.id });
await run(Tools.reply, ada, { id: t3.message.id, text: "not followed" });
check("an added thread doesn't count later messages unless followed", (await item(bob, t3.message.id)).unreadCount === 0);
await run(I.follow, bob, { thread: t3.message.id });
await run(Tools.reply, ada, { id: t3.message.id, text: "now followed" });
check("once followed, new messages count", (await item(bob, t3.message.id)).unreadCount >= 1, await item(bob, t3.message.id));

console.log("21. replying clears a snooze that ran out");
await run(I.snooze, bob, { id: th.message.id, until: "1h" });
db.prepare("UPDATE inbox_items SET snoozed_until = ? WHERE actor = 'executor:bob' AND item = ?").run(Date.now() - 1000, th.message.id);
check("an expired snooze is unread", (await item(bob, th.message.id)).unread === true);
await run(Tools.reply, bob, { id: th.message.id, text: "on it" });
check("replying reads it, snooze and all", (await item(bob, th.message.id)).unread === false, await item(bob, th.message.id));

console.log("22. inbox.wait returns a snooze that ran out between list and wait, once");
check("snoozed", (await run(I.snooze, bob, { id: t3.message.id, until: "1h" }))?.snoozedUntil !== undefined);
const listed = await run(I.list, bob, {});
// The snooze runs out just after the list, before (or while) the wait runs.
db.prepare("UPDATE inbox_items SET snoozed_until = ? WHERE actor = 'executor:bob' AND item = ?").run(Date.now() + 100, t3.message.id);
await new Promise((r) => setTimeout(r, 200));
const w1 = await run(I.wait, bob, { after: listed.cursor, timeout: 1 });
check("the wait returns the unsnoozed item", w1.change === "unsnoozed" && w1.item?.item === t3.message.id, w1);
const w2 = await run(I.wait, bob, { after: w1.cursor, timeout: 1 });
check("waiting on from its cursor doesn't return it again", w2.timedOut === true, w2);
check("old ix_ cursors still decode", (await run(I.wait, bob, { after: "ix_0", timeout: 1 })).cursor?.startsWith("ix_"));
check("zero durations are refused", isErr(await run(I.snooze, bob, { id: t3.message.id, until: "0m" }), "invalid_until"));

console.log("23. inbox.list pages by (time, item)");
const same = Date.now() - 10_000;
db.prepare("UPDATE inbox_items SET sort_at = ?, snoozed_until = NULL WHERE actor = 'executor:bob'").run(same);
const all = (await run(I.list, bob, { limit: 500 })).items.map((i: any) => i.item);
const seen: string[] = [];
let page = await run(I.list, bob, { limit: 1 });
for (let i = 0; i < 20 && page.items.length; i++) {
  seen.push(...page.items.map((x: any) => x.item));
  if (!page.before) break;
  page = await run(I.list, bob, { limit: 1, before: page.before });
}
check("paging one at a time through equal times sees every item once", JSON.stringify(seen) === JSON.stringify(all) && all.length > 2, { seen, all });

console.log("24. cursor_expired after prune");
const oldCursor = (await run(I.list, bob, {})).cursor;
await run(Tools.reply, ada, { id: th.message.id, text: "news 1" });
await run(Tools.reply, ada, { id: th.message.id, text: "news 2" });
db.prepare("UPDATE inbox_changes SET created_at = 0").run();
await run(T.prune, ada, {});
check("a cursor from before pruned changes fails", isErr(await run(I.wait, bob, { after: oldCursor, timeout: 1 }), "cursor_expired"));
const fresh = await run(I.list, bob, {});
check("a fresh cursor works", (await run(I.wait, bob, { after: fresh.cursor, timeout: 1 })).timedOut === true);

console.log("25. event label filters");
const lab = await run(Tools.post, ada, { channel: "general", text: "labeled", labels: { state: "open" } });
const c0 = (await run(Tools.events, ada, {})).cursor;
await run(Tools.label, ada, { id: lab.message.id, set: { kind: "bug" } });
await run(Tools.label, ada, { id: lab.message.id, set: { state: "closed" } });
await run(Tools.reply, bob, { id: lab.message.id, text: "a reply in a labeled thread" });
const other = await run(Tools.post, ada, { channel: "general", text: "other", labels: { state: "draft" } });
const c1 = (await run(Tools.events, ada, {})).cursor;
await run(Tools.label, ada, { id: other.message.id, set: { state: "review" } });
const open = (await run(Tools.events, ada, { after: c0, label: ["state=open"], limit: 100 })).events.map((e: any) => `${e.type}:${e.messageId === lab.message.id ? "lab" : e.messageId === other.message.id ? "other" : "reply"}`);
check("state=open matches the change that closed it (value before)", open.includes("labels.changed:lab"), open);
const closedEv = (await run(Tools.events, ada, { after: c1, label: ["state=open"], limit: 100 })).events;
check("state=open doesn't match draft -> review", closedEv.length === 0, closedEv.map((e: any) => e.payload));
const closed = (await run(Tools.events, ada, { after: c0, label: ["state=closed"], limit: 100 })).events.map((e: any) => e.type);
check("a reply matches when the root carries the label", closed.includes("message.posted"), closed);
const qt = await run(T.create, ada, { channel: "general", text: "queue me" });
const ct = (await run(Tools.events, ada, {})).cursor;
const claimed = await run(T.claim, ada, { id: qt.id });
await run(T.complete, ada, { id: qt.id, claim: claimed.claim.claim });
const readyEvs = (await run(Tools.events, ada, { after: ct, label: ["board.task=ready"], limit: 100 })).events.map((e: any) => e.type);
check("board.task=ready matches the claim that left ready, not the completion", JSON.stringify(readyEvs) === '["task.claimed"]', readyEvs);
const doneEvs = (await run(Tools.events, ada, { after: ct, label: ["board.task=completed"], limit: 100 })).events.map((e: any) => e.type);
check("board.task=completed matches the completion", JSON.stringify(doneEvs) === '["task.completed"]', doneEvs);

console.log("26. tasks.list pages");
for (let i = 0; i < 5; i++) await run(T.create, bob, { channel: "general", text: `page ${i}` });
db.prepare("UPDATE tasks SET created_at = 1").run();
const allTasks = (await run(T.list, bob, { state: "all", limit: 50 })).map((t: any) => t.id);
const paged: string[] = [];
let tp = await run(T.list, bob, { state: "all", limit: 2 });
for (let i = 0; i < 20 && tp.length; i++) {
  paged.push(...tp.map((t: any) => t.id));
  tp = await run(T.list, bob, { state: "all", limit: 2, after: tp.at(-1).id });
}
check("paging with after sees every task once", JSON.stringify(paged) === JSON.stringify(allTasks) && allTasks.length >= 7, { paged: paged.length, all: allTasks.length });

console.log("27. a lapsed lease reads as ready before the sweep");
const lt = await run(T.create, bob, { channel: "general", text: "lease me", labels: { step: "x" } });
await run(T.claim, bob, { id: lt.id, lease: 10 });
db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 1000, lt.id);
const lr = await run(Tools.read, bob, { target: lt.id });
check("the message label says ready", lr.messages[0].labels["board.task"] === "ready" && lr.task.state === "ready", lr.messages[0].labels);
const filtered = await run(Tools.read, bob, { target: "general", label: ["board.task=ready", "step=x"] });
check("read's board.task=ready filter finds it", filtered.threads.some((t: any) => t.root.id === lt.id));
check("tasks.list label filter finds it", (await run(T.list, bob, { label: ["board.task=ready"] })).some((t: any) => t.id === lt.id));

console.log("private thread events stay private");
const sp = await run(Tools.post, ada, { channel: "secret", text: "s", labels: { state: "open" } });
await run(A.revoke, ada, { from: "bob", scope: "secret" });
const bobOpen = (await run(Tools.events, bob, { after: "cur_0", label: ["state=open"], limit: 200 })).events;
check("bob's label-filtered events skip secret", bobOpen.every((e: any) => e.channel !== "secret") && !bobOpen.some((e: any) => e.messageId === sp.message.id));

summary("test-c-inbox-events");
