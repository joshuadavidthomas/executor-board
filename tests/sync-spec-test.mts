import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { applyDelivery, queueOutbound, deliverOutbound, messageForLink } from "../src/sync.ts";
import { hydrateOne } from "../src/board.ts";
import { insertMessage } from "../src/messages.ts";

const db = new DatabaseSync(":memory:");
const dir = new URL("../migrations", import.meta.url).pathname;
const files = readdirSync(dir).sort();
for (const f of files.filter((f) => f < "0007")) db.exec(readFileSync(`${dir}/${f}`, "utf8"));
// An old-style link and item, to check the migration carries them over.
db.exec("INSERT INTO sync_links VALUES ('old', 'github', 'acme/old', 'x', 0)");
db.exec("INSERT INTO sync_items VALUES ('msg_old', 'github', 'acme/old', 3, 0, 0)");
db.exec(readFileSync(`${dir}/0007_sync_spec.sql`, "utf8"));
const out: any = {};
out.migrated = { repos: db.prepare("SELECT repo, pulls_channel, issues_channel, send_replies FROM sync_repos").all(), copies: db.prepare("SELECT * FROM sync_copies").all() };

const sql: any = {
  exec(q: string, ...b: any[]) {
    const st = db.prepare(q);
    if (/^\s*(SELECT|WITH)/i.test(q) || /RETURNING/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error("one: " + q); return rows[0]; }, rowsWritten: rows.length }; }
    const r = st.run(...b); return { toArray: () => [], one: () => { throw new Error("none"); }, rowsWritten: Number(r.changes) };
  },
  transaction(w: any) { return w(sql); },
};
db.exec("INSERT INTO sync_repos VALUES ('github', 'acme/web', 'prs', 'issues', 1, 'x', 0)");
db.exec("INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at) VALUES ('executor:ada', 'executor:ada', NULL, 'ada', 'ada', NULL, 0, 0)");
db.exec("INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at) VALUES ('executor:octocat', 'executor:octocat', NULL, 'octocat', 'octocat', NULL, 0, 0)");
const repository = { full_name: "Acme/Web" };
const octo = { id: 1, login: "octocat" }, hubot = { id: 2, login: "Hubot" };
const labels = (id: string) => hydrateOne(sql, id).labels;

const issue = { number: 45, title: "Login broken", body: "cc @ada", html_url: "https://github.com/acme/web/issues/45", user: octo, state: "open", labels: [{ name: "Bug" }, { name: "good first issue" }], assignees: [hubot] };
const [i1] = applyDelivery(sql, "issues", { action: "opened", repository, issue });
out.issue = { channel: hydrateOne(sql, i1.id).channel, labels: labels(i1.id), mentions: hydrateOne(sql, i1.id).mentions };
applyDelivery(sql, "issues", { action: "unlabeled", repository, issue: { ...issue, labels: [{ name: "Bug" }], assignees: [] } });
out.issueRelabel = labels(i1.id);
applyDelivery(sql, "issues", { action: "edited", repository, issue: { ...issue, title: "Login broken on Safari" } });
out.issueEdited = hydrateOne(sql, i1.id).text.split("\n")[0];

const pr = { number: 123, title: "Fix login", body: "Fixes #45", html_url: "https://github.com/acme/web/pull/123", user: hubot, state: "open", draft: true, merged: false, head: { sha: "abc123" }, labels: [], assignees: [] };
const [p1] = applyDelivery(sql, "pull_request", { action: "opened", repository, pull_request: pr });
out.pr = { channel: hydrateOne(sql, p1.id).channel, labels: labels(p1.id) };
applyDelivery(sql, "issues", { action: "opened", repository, issue: { ...issue, number: 123, pull_request: {} } as any });
applyDelivery(sql, "pull_request", { action: "ready_for_review", repository, pull_request: { ...pr, draft: false, head: { sha: "def456" } } });
out.prReady = labels(p1.id);
const review = { id: 900, state: "APPROVED", body: "", html_url: "https://github.com/acme/web/pull/123#pullrequestreview-900", user: octo };
applyDelivery(sql, "pull_request_review", { action: "submitted", repository, pull_request: pr, review });
out.prApproved = labels(p1.id).review;
applyDelivery(sql, "pull_request_review_comment", { action: "created", repository, pull_request: pr, comment: { id: 77, body: "nit", html_url: "https://github.com/acme/web/pull/123#discussion_r77", user: octo, path: "src/a.ts", line: 4 } });
applyDelivery(sql, "issue_comment", { action: "created", repository, issue: { ...issue, number: 123, pull_request: {} } as any, comment: { id: 55, body: "thanks!", html_url: "https://github.com/acme/web/pull/123#issuecomment-55", user: octo } });
applyDelivery(sql, "issue_comment", { action: "edited", repository, issue: { ...issue, number: 123, pull_request: {} } as any, comment: { id: 55, body: "thanks a lot!", html_url: "https://github.com/acme/web/pull/123#issuecomment-55", user: octo } });
applyDelivery(sql, "pull_request_review", { action: "dismissed", repository, pull_request: pr, review: { ...review, state: "DISMISSED" }, sender: hubot });
applyDelivery(sql, "pull_request", { action: "closed", repository, pull_request: { ...pr, draft: false, state: "closed", merged: true } });
out.prFinal = labels(p1.id);
out.prReplies = db.prepare("SELECT author, substr(text, 1, 40) AS text FROM messages WHERE re = ? ORDER BY posted_seq").all(p1.id);
out.threadsForPr = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE re IS NULL AND channel = 'prs'").get();
out.links = {
  pr: messageForLink(sql, "https://github.com/acme/web/pull/123") === p1.id,
  comment: messageForLink(sql, "https://github.com/acme/web/pull/123#issuecomment-55") !== undefined,
  review: messageForLink(sql, "https://github.com/Acme/Web/pull/123#discussion_r77") !== undefined,
  none: messageForLink(sql, "https://github.com/acme/web/issues/999"),
};

// Outbound
const ada = { id: "executor:ada", principal: "executor:ada", profile: null, handle: "ada", displayName: null };
const r1 = insertMessage(sql, ada, { channel: "prs", re: p1.id, replyTo: null, text: "board reply" });
const r2 = insertMessage(sql, ada, { channel: "prs", re: p1.id, replyTo: null, text: "secret", noSync: true });
const root = insertMessage(sql, ada, { channel: "prs", re: null, replyTo: null, text: "board-only thread" });
out.queue = { reply: queueOutbound(sql, r1.id), noSync: queueOutbound(sql, r2.id), boardRoot: queueOutbound(sql, root.id) };
const calls: any[] = [];
const okFetch = async (url: string, init: any) => { calls.push([url, JSON.parse(init.body).body]); return new Response(JSON.stringify({ id: 4242, html_url: "https://github.com/acme/web/pull/123#issuecomment-4242" }), { status: 201 }); };
const account = { headers: () => ({ authorization: "Bearer x" }) };
await deliverOutbound({ sql, fetch: okFetch as any, app: { accounts: { github: [account] } } }, r1.id);
out.delivered = { calls, outbox: db.prepare("SELECT status, attempts FROM sync_outbox WHERE message_id = ?").get(r1.id) };
// The echo from GitHub is recognized, not duplicated.
applyDelivery(sql, "issue_comment", { action: "created", repository, issue: { ...issue, number: 123, pull_request: {} } as any, comment: { id: 4242, body: calls[0][1], html_url: "u", user: hubot } });
out.echoReplies = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE re = ?").get(p1.id);

// Failures: five attempts, then message.sync_failed.
const r3 = insertMessage(sql, ada, { channel: "prs", re: p1.id, replyTo: null, text: "will fail" });
queueOutbound(sql, r3.id);
const badFetch = async () => new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: 403 });
for (let i = 0; i < 6; i++) {
  db.prepare("UPDATE sync_outbox SET next_at = 0 WHERE message_id = ?").run(r3.id);
  await deliverOutbound({ sql, fetch: badFetch as any, app: { accounts: { github: [account] } } }, r3.id);
}
out.failed = { outbox: db.prepare("SELECT status, attempts, last_error FROM sync_outbox WHERE message_id = ?").get(r3.id), event: db.prepare("SELECT type, payload FROM events WHERE type = 'message.sync_failed'").all(), syncError: hydrateOne(sql, r3.id).syncError };
console.log(JSON.stringify(out, null, 1));
