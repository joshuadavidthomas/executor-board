// L. Managers delete others' messages: ada (admin), bob (a member), carol (manages #mod), GitHub mocked.
import { makeBoard, run, check, isErr, summary, githubDeliveries } from "./harness.mts";
import * as A from "../src/access-tools.ts";
import * as T from "../src/tasks.ts";
import * as Y from "../src/sync.ts";
import * as Tools from "../src/tools.ts";
import { removeChannel } from "../src/channel-remove.ts";

const { db, sql, ctxFor } = makeBoard();
const ada = ctxFor("ada", "ada");
const [bob, carol] = ["bob", "carol"].map((h) => ctxFor(h, h));
const del = (ctx: any, id: string, extra: any = {}) => run(Tools.remove, ctx, { id, ...extra });
const row = (id: string) => db.prepare("SELECT text, deleted_at, deleted_by FROM messages WHERE id = ?").get(id) as any;
const count = (q: string, ...b: any[]) => (db.prepare(q).get(...b) as any).n as number;

await run(Tools.createChannel, ada, { path: "mod" }); // ada's first write makes her the admin
await run(Tools.post, bob, { channel: "general", text: "hi" });
await run(Tools.post, carol, { channel: "general", text: "hi" });
await run(A.grant, ada, { to: "carol", scope: "mod", can: ["manage"] });

console.log("80. who may delete someone else's message");
const bobs = await run(Tools.post, bob, { channel: "mod", text: "spam spam" });
const bobsElsewhere = await run(Tools.post, bob, { channel: "general", text: "fine here" });
const profilePost = await run(Tools.post, bob, { channel: "mod", text: "from my agent", as: "helper" });
const carols = await run(Tools.post, carol, { channel: "mod", text: "carol's" });
check("a member without manage: not_author", isErr(await del(bob, carols.message.id), "not_author"));
check("a manager acting as a profile: not_author", isErr(await del(carol, bobs.message.id, { as: "bot" }), "not_author"));
check("a manager of another channel: not_author outside it", isErr(await del(carol, bobsElsewhere.message.id), "not_author"));
check("a stale ifRevision: revision_conflict", isErr(await del(carol, bobs.message.id, { ifRevision: 99 }), "revision_conflict"));
const modded = await del(carol, bobs.message.id, { ifRevision: bobs.message.revision });
check("the channel's manager deletes it: a tombstone", modded.deleted === true && modded.text === "" && row(bobs.message.id).deleted_at !== null, modded);
check("deletedBy names the manager", modded.deletedBy?.handle === "carol", modded.deletedBy);
check("deleted_by is stored", row(bobs.message.id).deleted_by === "executor:carol" || String(row(bobs.message.id).deleted_by).includes("carol"), row(bobs.message.id));
check("the event's actor is the manager", count("SELECT COUNT(*) AS n FROM events WHERE type = 'message.deleted' AND message_id = ? AND actor LIKE '%carol%'", bobs.message.id) === 1);
check("deleting it again: message_deleted", isErr(await del(carol, bobs.message.id), "message_deleted"));
const profileGone = await del(carol, profilePost.message.id);
check("a manager deletes a profile's message too", profileGone.deleted === true && profileGone.deletedBy?.handle === "carol", profileGone);
const adminGone = await del(ada, bobsElsewhere.message.id);
check("an admin (manage everywhere) deletes in any channel", adminGone.deleted === true && adminGone.deletedBy?.handle === "ada", adminGone);

console.log("81. editing stays author-only");
const another = await run(Tools.post, bob, { channel: "mod", text: "edit me" });
check("a manager can't edit someone else's message", isErr(await run(Tools.edit, carol, { id: another.message.id, text: "changed" }), "not_author"));
const own = await del(bob, another.message.id);
check("an author's own delete has no deletedBy", own.deleted === true && own.deletedBy === undefined, own);

console.log("82. a task's root deleted by a manager cancels the task");
const task = await run(T.create, ada, { channel: "mod", text: "do a thing" });
await del(carol, task.id);
const after = db.prepare("SELECT state FROM tasks WHERE id = ?").get(task.id) as any;
check("the task is canceled", after?.state === "canceled", after);

console.log("83. GitHub content: only the board's copy goes, and sync doesn't bring it back");
await run(Y.link, ada, { repo: "acme/web", channel: "mod" });
const deliver = githubDeliveries(sql, "acme/web");
const issue = { number: 9, title: "Spam", body: "buy now", html_url: "https://github.com/acme/web/issues/9", user: { id: 5, login: "spammer" }, author_association: "NONE", state: "open" };
const [root] = deliver("issues", { action: "opened", issue });
const comment = { id: 501, body: "more spam", html_url: "https://github.com/acme/web/issues/9#c501", user: { id: 5, login: "spammer" }, author_association: "NONE" };
deliver("issue_comment", { action: "created", issue, comment });
const reply = (db.prepare("SELECT message_id AS id FROM sync_copies WHERE kind = 'comment' AND external_id = 501").get() as any).id;
check("bob can't delete a GitHub user's message", isErr(await del(bob, root.id), "not_author"));
const ghGone = await del(carol, root.id);
check("the manager deletes the synced root", ghGone.deleted === true && ghGone.deletedBy?.handle === "carol", ghGone);
check("its sync copy stays, so it's still recognised", count("SELECT COUNT(*) AS n FROM sync_copies WHERE message_id = ?", root.id) === 1);
const replyGone = await del(carol, reply);
check("and a synced comment", replyGone.deleted === true, replyGone);
deliver("issues", { action: "edited", issue: { ...issue, body: "buy now!!" } });
deliver("issues", { action: "labeled", issue: { ...issue, labels: [{ name: "spam" }] } });
deliver("issue_comment", { action: "edited", issue, comment: { ...comment, body: "edited spam" } });
deliver("issue_comment", { action: "created", issue, comment: { ...comment, id: 502, body: "even more" } });
check("an edit on GitHub doesn't restore the root", row(root.id).text === "" && row(root.id).deleted_at !== null, row(root.id));
check("nor the comment", row(reply).text === "", row(reply));
check("no labels land on the tombstone", count("SELECT COUNT(*) AS n FROM labels WHERE message_id = ?", root.id) === 0);
check("a new comment on the deleted thread isn't mirrored", count("SELECT COUNT(*) AS n FROM sync_copies WHERE external_id = 502") === 0);
check("no new live messages appeared", count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'mod' AND deleted_at IS NULL") === count("SELECT COUNT(*) AS n FROM messages WHERE channel = 'mod' AND deleted_at IS NULL AND author NOT LIKE 'github:%'"));
const otherIssue = { ...issue, number: 10, html_url: "https://github.com/acme/web/issues/10", title: "Real bug" };
const [fresh] = deliver("issues", { action: "opened", issue: otherIssue });
check("other issues still sync", typeof fresh?.id === "string" && row(fresh.id).deleted_at === null, fresh);

console.log("84. channels.remove declares no Executor approval, and a manager can empty a channel now");
const sym = Object.getOwnPropertySymbols(removeChannel)[0]!;
const def: any = (removeChannel as any)[sym];
check("channels.remove declares no Executor approval (the app's UI can't call one that does)", def?.approval === undefined, Object.keys(def ?? {}));
await run(Tools.createChannel, ada, { path: "trash" });
await run(A.grant, ada, { to: "carol", scope: "trash", can: ["manage"] });
const t1 = await run(Tools.post, bob, { channel: "trash", text: "one" });
const t2 = await run(Tools.reply, ada, { id: t1.message.id, text: "two" });
const blocked = await run(removeChannel, carol, { channel: "trash" });
check("with others' messages: channel_not_empty, pointing at manager deletes", isErr(blocked, "channel_not_empty") && blocked.includes("anyone's"), blocked);
await del(carol, t2.message.id);
await del(carol, t1.message.id);
const gone = await run(removeChannel, carol, { channel: "trash" });
check("after the manager deletes them, the channel goes", gone?.path === "trash", gone);

summary("test-l-moderation");
