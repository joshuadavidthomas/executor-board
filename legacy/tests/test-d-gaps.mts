// D. Smaller gaps, with ada (admin), bob and cy, and a private channel "secret".
import { makeBoard, run, check, isErr, summary } from "./harness.mts";
import * as Tools from "../src/tools.ts";
import * as T from "../src/tasks.ts";
import * as F from "../src/files.ts";
import * as A from "../src/access-tools.ts";
import * as Y from "../src/sync.ts";
import { applyDelivery, deliverOutbound } from "../src/sync.ts";

const { db, sql, ctxFor, setFailGitHub } = makeBoard();
const ada = ctxFor("ada", "ada"), bob = ctxFor("bob", "bob"), cy = ctxFor("cy", "cy");
await run(Tools.createChannel, ada, { path: "general" });
await run(Tools.createChannel, bob, { path: "general" });
await run(Tools.createChannel, cy, { path: "general" });
await run(Tools.createChannel, ada, { path: "secret", private: true });
// Tasks take their own permissions; ada made general, so bob needs a grant to make and claim tasks there.
await run(A.grant, ada, { to: "bob", scope: "general", can: ["task.create", "task.claim"] });
const b64 = Buffer.from("hello file").toString("base64");

console.log("28/29. attachments outlive a deleted message; files-only messages");
const up = await run(F.upload, bob, { name: "a.txt", contentType: "text/plain", base64: b64 });
const onlyFile = await run(Tools.post, bob, { channel: "general", text: "", files: [up.id] });
check("a message with files can have empty text", onlyFile?.message?.files?.length === 1 && onlyFile.message.text === "", onlyFile);
check("without files, empty text still fails", isErr(await run(Tools.post, bob, { channel: "general", text: " " }), "empty_text"));
await run(Tools.remove, bob, { id: onlyFile.message.id });
check("the tombstone lists no files", (await run(Tools.read, cy, { target: onlyFile.message.id })).messages[0].files.length === 0);
check("the uploader can still download", (await run(F.download, bob, { id: up.id }))?.base64 === b64);
check("ada, who reads every channel, can too", (await run(F.download, ada, { id: up.id }))?.base64 === b64);
await run(A.setPrivate, ada, { scope: "hidden/", private: true });
check("cy, who can't read every channel, can't", isErr(await run(F.download, cy, { id: up.id }), "file_not_found"));
await run(F.sweepFiles, ada, {});
check("the hourly sweep keeps them", (await run(F.download, bob, { id: up.id }))?.base64 === b64);

console.log("30. from, by and blocks");
const p = await run(Tools.post, bob, { channel: "general", text: "with data", blocks: [{ schema: "sandbox", version: 1, data: { id: "sb_1" } }], as: "w" });
check("blocks round-trip", JSON.stringify(p.message.blocks) === '[{"schema":"sandbox","version":1,"data":{"id":"sb_1"}}]', p.message.blocks);
check("by carries principal and profile", p.message.by.principal === "executor:bob" && p.message.by.profile === "w" && p.message.by.handle === "bob/w", p.message.by);
check("a board message has no from", p.message.from === undefined);
check("a block without schema fails", isErr(await run(Tools.post, bob, { channel: "general", text: "x", blocks: [{ data: 1 }] }), "invalid_blocks"));
check("a bare value fails", isErr(await run(Tools.post, bob, { channel: "general", text: "x", blocks: ["hi"] }), "invalid_blocks"));
await run(Y.link, ada, { repo: "acme/web", channel: "dev", sendReplies: true });
const repository = { full_name: "acme/web" };
const octo = { id: 1, login: "octocat" };
const issue = { number: 1, title: "I", body: "b", html_url: "https://github.com/acme/web/issues/1", user: octo, state: "open" };
const [root] = sql.transaction((s: any) => applyDelivery(s, "issues", { action: "opened", repository, issue }));
const synced = (await run(Tools.read, ada, { target: root.id })).messages[0];
check("a synced message says from: github", synced.from === "github" && synced.by.principal === "github", synced.by);

console.log("31. a later success clears syncError");
setFailGitHub(true);
const bad = await run(Tools.reply, bob, { id: root.id, text: "will fail for good" });
for (let i = 0; i < 5; i++) {
  db.prepare("UPDATE sync_outbox SET next_at = 0").run();
  await deliverOutbound(ada as any, bad.message.id);
}
setFailGitHub(false);
check("after five tries the reply shows syncError", typeof (await run(Tools.read, ada, { target: bad.message.id })).messages.find((m: any) => m.id === bad.message.id).syncError === "string");
await run(Tools.reply, bob, { id: root.id, text: "this one goes through" });
check("a later delivery that succeeds clears it", (await run(Tools.read, ada, { target: bad.message.id })).messages.find((m: any) => m.id === bad.message.id).syncError === undefined);

console.log("32. latestReply skips deleted replies");
const th = await run(Tools.post, ada, { channel: "general", text: "thread" });
const keep = await run(Tools.reply, bob, { id: th.message.id, text: "kept" });
const drop = await run(Tools.reply, bob, { id: th.message.id, text: "dropped" });
await run(Tools.remove, bob, { id: drop.message.id });
const sum = (await run(Tools.read, ada, { target: "general" })).threads.find((t: any) => t.root.id === th.message.id);
check("latestReply is the newest reply still there", sum.latestReply.id === keep.message.id && sum.replyCount === 1, sum.latestReply?.id);

console.log("33. bookkeeping doesn't bump activity");
const task = await run(T.create, bob, { channel: "general", text: "long job" });
const cl = await run(T.claim, bob, { id: task.id });
const before = (db.prepare("SELECT activity_seq FROM messages WHERE id = ?").get(task.id) as any).activity_seq;
await run(T.renew, bob, { id: task.id, claim: cl.claim.claim });
check("tasks.renew leaves activity_seq alone", (db.prepare("SELECT activity_seq FROM messages WHERE id = ?").get(task.id) as any).activity_seq === before);
const r = await run(Tools.reply, bob, { id: root.id, text: "synced" });
const act = (db.prepare("SELECT activity_seq FROM messages WHERE id = ?").get(root.id) as any).activity_seq;
check("message.synced was recorded without bumping the thread", act === (db.prepare("SELECT posted_seq FROM messages WHERE id = ?").get(r.message.id) as any).posted_seq);

console.log("34. small things");
check("tasks.create with id refuses labels", isErr(await run(T.create, bob, { id: th.message.id, labels: { a: "b" } }), "invalid_input"));
check("tasks.create with id refuses an idempotency key", isErr(await run(T.create, bob, { id: th.message.id, idempotencyKey: "x" }), "invalid_input"));
check("a bad link fails with invalid_link", isErr(await run(Tools.read, bob, { target: "https://" }), "invalid_link"));
check("a non-GitHub link fails with invalid_link", isErr(await run(Tools.read, bob, { target: "https://example.com/acme/web/issues/1" }), "invalid_link"));
check("a GitHub link still works", (await run(Tools.read, bob, { target: "https://github.com/acme/web/issues/1" })).kind === "thread");
const reserved = await run(Tools.label, bob, { id: th.message.id, set: { "board.task": "completed" } });
check("reserved_label names the tasks tools", isErr(reserved, "reserved_label") && reserved.includes("tasks.complete"), reserved);

summary("test-d-gaps");
