// A. Private-channel leaks, with ada (admin), bob and cy, and a private channel "secret".
import { makeBoard, run, check, isErr, summary, sleep } from "./harness.mts";
import * as Tools from "../src/tools.ts";
import * as I from "../src/inbox.ts";
import * as T from "../src/tasks.ts";
import * as A from "../src/access-tools.ts";
import * as Y from "../src/sync.ts";

const { db, ctxFor } = makeBoard();
const ada = ctxFor("ada", "ada"), bob = ctxFor("bob", "bob"), cy = ctxFor("cy", "cy");
await run(Tools.createChannel, ada, { path: "general" }); // ada writes first: admin
await run(Tools.createChannel, bob, { path: "lobby" });
await run(Tools.createChannel, cy, { path: "lobby" });
check("ada creates a private channel", (await run(Tools.createChannel, ada, { path: "secret", private: true }))?.private === true);

console.log("1. follows and mention follows");
const pub = await run(Tools.post, ada, { channel: "general", text: "public thread" });
await run(I.follow, bob, { thread: pub.message.id });
await run(I.follow, bob, { channel: "general" });
const sec = await run(Tools.post, ada, { channel: "secret", text: "hey @bob look" });
const bobFollowsSecret = db.prepare("SELECT 1 FROM follows WHERE actor = 'executor:bob' AND target = ?").all(sec.message.id);
check("mention in unreadable channel doesn't follow", bobFollowsSecret.length === 0);
check("mention in unreadable channel doesn't reach the inbox", (await run(I.list, bob, {})).items.every((i: any) => i.thread !== sec.message.id));
await run(A.setPrivate, ada, { scope: "general", private: true });
const follows = await run(I.follows, bob, {});
check("follows hides threads and channels bob can no longer read", follows.threads.length === 0 && follows.channels.length === 0, follows);
await run(A.setPrivate, ada, { scope: "general", private: false });
check("follows shows them again once readable", (await run(I.follows, bob, {})).threads.length === 1);

console.log("2. wait reloads access on every poll");
await run(A.grant, ada, { to: "bob", scope: "secret", can: ["read"] });
const start = (await run(Tools.events, bob, {})).cursor;
const waiting = run(Tools.wait, bob, { channel: "secret", after: start, timeout: 3 });
await sleep(400);
await run(A.revoke, ada, { from: "bob", scope: "secret" });
await run(Tools.post, ada, { channel: "secret", text: "after revoke" });
const waited = await waiting;
check("wait doesn't return a post made after access was revoked", waited.timedOut === true, waited);

console.log("3. message-less events and msg_ cursors");
await run(A.setPrivate, ada, { scope: "vault/", private: true }); // a private scope with no channels yet
const bobEvents = (await run(Tools.events, bob, { after: "cur_0", limit: 200 })).events;
check("bob gets no message-less events while a private scope he can't read exists", bobEvents.every((e: any) => e.messageId), bobEvents.filter((e: any) => !e.messageId).map((e: any) => e.type));
check("bob gets no events from secret", bobEvents.every((e: any) => e.channel !== "secret"));
const adaEvents = (await run(Tools.events, ada, { after: "cur_0", limit: 200 })).events;
check("ada (reads everything) still gets channel.created", adaEvents.some((e: any) => e.type === "channel.created"));
await run(A.grant, ada, { to: "bob", scope: "vault/a", can: ["read"] });
const bobEvents2 = (await run(Tools.events, bob, { after: "cur_0", limit: 200 })).events;
check("a grant on one channel under a private subtree isn't 'reads everything'", bobEvents2.every((e: any) => e.messageId));
await run(A.grant, ada, { to: "cy", scope: "/", can: ["read"] });
const cyEvents = (await run(Tools.events, cy, { after: "cur_0", limit: 200 })).events;
check("read on / reads everything, so cy gets channel.created", cyEvents.some((e: any) => e.type === "channel.created"));
check("events after a secret msg_ id fail as message_not_found", isErr(await run(Tools.events, bob, { after: sec.message.id }), "message_not_found"));
check("wait after a secret msg_ id fails as message_not_found", isErr(await run(Tools.wait, bob, { after: sec.message.id, timeout: 1 }), "message_not_found"));
check("read after a secret msg_ id fails as message_not_found", isErr(await run(Tools.read, bob, { target: "general", after: sec.message.id }), "message_not_found"));
check("events with thread in secret fail", isErr(await run(Tools.events, bob, { after: "cur_0", thread: sec.message.id }), "message_not_found"));

console.log("4. channels.create and makePrivate");
check("bob can't create a channel in a private subtree he can't read", isErr(await run(Tools.createChannel, bob, { path: "secret" }), "forbidden"));
await run(A.grant, ada, { to: "bob", scope: "vault/", can: ["post"] });
check("post without read can't create a channel", isErr(await run(Tools.createChannel, bob, { path: "vault/b" }), "forbidden"));
await run(A.grant, ada, { to: "bob", scope: "secret", can: ["manage"] });
check("manage without read can't make secret private again to grab all", isErr(await run(A.setPrivate, bob, { scope: "secret", private: true }), "forbidden"));
check("so bob still can't read secret", isErr(await run(Tools.read, bob, { target: "secret" }), "forbidden"));
await run(A.revoke, ada, { from: "bob", scope: "secret" });
const mine = await run(Tools.createChannel, bob, { path: "bobs-room", private: true });
check("bob's own private channel keeps his access", mine.private === true && (await run(A.check, bob, { channel: "bobs-room" })).can.includes("read"));

console.log("5. sync.list, sync.link and sync.unlink");
const linked = await run(Y.link, ada, { repo: "acme/web", channel: "secret" });
check("ada links acme/web to secret", linked.links?.some((l: any) => l.repo === "acme/web"), linked);
check("bob's sync.list doesn't show it", (await run(Y.list, bob, {})).links.length === 0);
await run(A.grant, ada, { to: "bob", scope: "lobby", can: ["sync"] });
check("bob can't relink a repo out of a channel he can't sync", isErr(await run(Y.link, bob, { repo: "Acme/Web", channel: "lobby" }), "forbidden"));
check("the link stays on secret", (db.prepare("SELECT issues_channel FROM sync_repos").get() as any).issues_channel === "secret");
check("bob can't unlink it either (name normalized)", isErr(await run(Y.unlink, bob, { repo: "https://github.com/Acme/Web.git" }), "forbidden"));
await run(Y.unlink, ada, { repo: "https://github.com/Acme/Web" });
check("unlink normalizes the repo name", (db.prepare("SELECT COUNT(*) AS n FROM sync_repos").get() as any).n === 0);

console.log("6. labels take the label permission");
await run(A.grant, ada, { to: "bob", scope: "secret", can: ["read", "post"] });
check("post with labels needs label", isErr(await run(Tools.post, bob, { channel: "secret", text: "x", labels: { k: "v" } }), "can't label"));
check("post without labels is fine", (await run(Tools.post, bob, { channel: "secret", text: "x" }))?.message?.id);
check("reply with labels needs label", isErr(await run(Tools.reply, bob, { id: sec.message.id, text: "x", labels: { k: "v" } }), "can't label"));
check("tasks.create with labels needs label", isErr(await run(T.create, bob, { channel: "secret", text: "t", labels: { k: "v" } }), "can't label"));
check("tasks.createMany with labels needs label", isErr(await run(T.createMany, bob, { channel: "secret", tasks: [{ text: "t", labels: { k: "v" } }] }), "can't label"));

console.log("7. idempotency keys");
const first = await run(Tools.post, bob, { channel: "lobby", text: "once", idempotencyKey: "k1" });
check("same key, same channel returns the post", (await run(Tools.post, bob, { channel: "lobby", text: "once", idempotencyKey: "k1" })).message.id === first.message.id);
check("same key, other channel fails", isErr(await run(Tools.post, bob, { channel: "general", text: "once", idempotencyKey: "k1" }), "idempotency_key_reused"));
const r1 = await run(Tools.reply, bob, { id: first.message.id, text: "r", idempotencyKey: "k2" });
check("reply key reused in another thread fails", isErr(await run(Tools.reply, bob, { id: pub.message.id, text: "r", idempotencyKey: "k2" }), "idempotency_key_reused"));
check("reply key reused as a post fails", isErr(await run(Tools.post, bob, { channel: "lobby", text: "r", idempotencyKey: "k2" }), "idempotency_key_reused"));
check("reply retry returns it", (await run(Tools.reply, bob, { id: first.message.id, text: "r", idempotencyKey: "k2" })).message.id === r1.message.id);
const s1 = await run(Tools.post, bob, { channel: "secret", text: "s", idempotencyKey: "k3" });
await run(A.grant, ada, { to: "bob", scope: "secret", can: ["post"] });
await run(A.revoke, ada, { from: "bob", scope: "secret", can: ["read"] });
check("a retry needs read on the found message's channel", isErr(await run(Tools.post, bob, { channel: "secret", text: "s", idempotencyKey: "k3" }), "forbidden"), s1.message.id);
const plan = await run(T.createMany, bob, { channel: "lobby", tasks: [{ text: "p" }], idempotencyKey: "plan" });
check("plan key in another channel fails", isErr(await run(T.createMany, bob, { channel: "general", tasks: [{ text: "p" }], idempotencyKey: "plan" }), "idempotency_key_reused"), plan);
check("tasks.create key used by a plain post fails", isErr(await run(T.create, bob, { channel: "lobby", text: "once", idempotencyKey: "k1" }), "idempotency_key_reused"));

console.log("8. task prerequisites");
const secretTask = await run(T.create, ada, { channel: "secret", text: "secret work" });
check("bob can't make a task wait on a task he can't read", isErr(await run(T.create, bob, { channel: "lobby", text: "t", needs: [secretTask.id] }), "forbidden"));
const adaPublic = await run(T.create, ada, { channel: "lobby", text: "pub", needs: [secretTask.id] });
check("ada can", adaPublic.state === "waiting");
const seen = (await run(T.list, bob, { channel: "lobby" })).find((t: any) => t.id === adaPublic.id);
check("bob sees the prerequisite's state as hidden", seen.needs[0].state === "hidden", seen.needs);
const read = await run(Tools.read, bob, { target: adaPublic.id });
check("read's task hides it too", read.task.needs[0].state === "hidden");
const bobTask = await run(T.create, bob, { channel: "lobby", text: "bt" });
check("tasks.needs checks read too", isErr(await run(T.needs, bob, { id: bobTask.id, needs: [secretTask.id] }), "forbidden"));

console.log("9. inbox.add, mark, snooze and wait");
check("inbox.add needs read", isErr(await run(I.add, bob, { id: secretTask.id }), "forbidden"));
await run(A.grant, ada, { to: "bob", scope: "secret", can: ["read"] });
const sec2 = await run(Tools.post, ada, { channel: "secret", text: "hello @bob" });
check("with read, the mention arrives", (await run(I.list, bob, {})).items.some((i: any) => i.thread === sec2.message.id));
const ixCursor = (await run(I.list, bob, {})).cursor;
await run(Tools.reply, ada, { id: sec2.message.id, text: "more" });
await run(A.revoke, ada, { from: "bob", scope: "secret", can: ["read"] });
check("mark on an unreadable item fails cleanly", isErr(await run(I.mark, bob, { id: sec2.message.id }), "not_in_inbox"));
check("snooze too", isErr(await run(I.snooze, bob, { id: sec2.message.id, until: "1h" }), "not_in_inbox"));
check("unsnooze too", isErr(await run(I.unsnooze, bob, { id: sec2.message.id }), "not_in_inbox"));
const iw = await run(I.wait, bob, { after: ixCursor, timeout: 1 });
check("inbox.wait skips changes to items bob can't read", iw.timedOut === true, iw);

console.log("10. follow and unfollow need read");
check("follow secret/ needs read at secret", isErr(await run(I.follow, bob, { channel: "secret/" }), "forbidden"));
check("unfollow needs read", isErr(await run(I.unfollow, bob, { thread: sec2.message.id }), "forbidden"));
check("follow lobby/ is fine", (await run(I.follow, bob, { channel: "lobby/" })).target === "lobby/");

console.log("11. actors and mentions");
await run(Tools.post, ada, { channel: "secret", text: "spy here", as: "spy" });
await run(Tools.post, ada, { channel: "lobby", text: "helper here", as: "helper" });
const bobActors = (await run(Tools.actors, bob, {})).map((a: any) => a.handle);
check("bob doesn't see ada/spy, who wrote only in secret", !bobActors.includes("ada/spy"), bobActors);
check("bob sees members and ada/helper", ["ada", "bob", "cy", "ada/helper"].every((h) => bobActors.includes(h)), bobActors);
check("ada sees ada/spy", (await run(Tools.actors, ada, {})).some((a: any) => a.handle === "ada/spy"));
const m = await run(Tools.post, bob, { channel: "lobby", text: "hi @ada/spy and @ada/helper and @[executor:ada+spy]" });
check("bob's @ada/spy stays plain text", m.message.mentions.map((x: any) => x.handle).join(",") === "ada/helper", m);
check("with a warning", m.warnings.some((w: string) => w.includes("ada/spy")));
await run(Tools.reply, bob, { id: m.message.id, text: "me again", as: "own" });
check("bob sees his own profile", (await run(Tools.actors, bob, {})).some((a: any) => a.handle === "bob/own"));

console.log("12. claim counts only readable channels");
for (let i = 0; i < 51; i++) db.prepare("INSERT INTO channels (path, created_by, created_at) VALUES (?, 'executor:ada', 0)").run(`hush/c${i}`);
await run(A.setPrivate, ada, { scope: "hush/", private: true });
check("ada (reads all 51) hits the limit", isErr(await run(T.claim, ada, { channel: "hush/" }), "channel_tree_too_large"));
const bobClaim = await run(T.claim, bob, { channel: "hush/" });
check("bob (reads none) gets nothing_ready, not the size of hush/", bobClaim.claimed === false && bobClaim.reason === "nothing_ready", bobClaim);

summary("test-a-leaks");
