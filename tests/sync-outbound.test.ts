// The board to GitHub, with GitHub faked (tests/github.ts): a reply in a
// synced thread goes out through its SendReply workflow after the write.
// From legacy/tests sync-spec-test (what's queued, the echo, five attempts),
// test-b 15 (dropped and already-copied replies) and 18 (edits, deletes and
// mentions going out), test-d 31 (`syncError`) and test-g 37 (a copied
// reply's provenance). The hourly sweep's restart of a stale send is new.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { gh, syncBoard } from "./github.ts";

const octo = gh.user(1, "octocat");

const setup = (link: Record<string, unknown> = { sendReplies: true }, options = {}) =>
  Effect.gen(function* () {
    const s = yield* syncBoard(link, options);
    const { id: root, issue } = yield* s.openIssue(7, octo, "COLLABORATOR");
    const outbox = (id: string) =>
      s.db.first<{ status: string; attempts: number; last_error: string | null }>("SELECT status, attempts, last_error FROM sync_outbox WHERE message_id = ?", id);
    const posts = () => s.github.state.calls.filter((c) => c.method === "POST" && c.path.endsWith("/comments"));
    return { ...s, root, issue, outbox, posts };
  });

it.effect("a reply in a synced thread goes to GitHub as a comment; noSync and board threads don't, and the echo isn't synced back", () =>
  Effect.gen(function* () {
    const { ada, board, root, issue, send, outbox, posts, github, db } = yield* setup();
    const sent = yield* ada("reply", { id: root, text: "board reply" });
    yield* board.settle;
    expect(posts().map((c) => c.path)).toEqual(["/repos/acme/web/issues/7/comments"]);
    const body: string = posts()[0]!.body.body;
    expect(body).toBe(`**@ada** on Board:\n\nboard reply\n<!-- board:${sent.message.id} -->`);
    expect(yield* outbox(sent.message.id)).toMatchObject({ status: "done", attempts: 1 });
    const where = yield* ada("sync.where", { id: sent.message.id });
    expect(where).toMatchObject({ threads: [{ provider: "github", repo: "acme/web", kind: "issue", number: 7 }], delivery: "done" });
    expect(where.messageUrl).toMatch(/#issuecomment-\d+$/);
    // A copied reply stays the board's in its provenance.
    const copied = (yield* ada("read", { target: root })).messages.find((m: any) => m.id === sent.message.id);
    expect(copied.provenance).toMatchObject({ origin: "board", actorKind: "principal" });
    expect(copied.provenance.repository).toBeUndefined();
    // Its delivery receipt is bookkeeping: left out of events unless asked for.
    expect((yield* ada("events", { after: "cur_0", types: ["message.synced"] })).events).toHaveLength(1);
    expect((yield* ada("events", { after: "cur_0" })).events.some((e: any) => e.type === "message.synced")).toBe(false);

    const secret = yield* ada("reply", { id: root, text: "secret", noSync: true });
    const local = yield* ada("post", { channel: "dev", text: "board-only thread" });
    yield* ada("reply", { id: local.message.id, text: "in a board thread" });
    yield* board.settle;
    expect(yield* outbox(secret.message.id)).toBeUndefined();
    expect(posts()).toHaveLength(1);

    // The echo from GitHub is recognized, not duplicated.
    const commentId = [...github.state.comments.keys()][0]!;
    yield* send("issue_comment", { action: "created", issue, comment: gh.comment(commentId, 7, gh.user(9000, "board-bot"), body) });
    expect((yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE re = ?", root)).n).toBe(2);
  }).pipe(Effect.scoped),
);

it.effect("a refused send backs off on the durable clock; after five attempts it's failed, logged and shown, and a later success clears it", () =>
  Effect.gen(function* () {
    const { ada, board, root, outbox, posts, github } = yield* setup();
    github.state.failComments = 403;
    const bad = yield* ada("reply", { id: root, text: "will fail for good" });
    yield* board.settle;
    expect(yield* outbox(bad.message.id)).toMatchObject({ status: "pending", attempts: 1 });
    yield* board.advance("29 seconds");
    expect(posts()).toHaveLength(1);
    yield* board.advance("1 second");
    expect(posts()).toHaveLength(2);
    yield* board.advance("1 minute");
    yield* board.advance("2 minutes");
    yield* board.advance("4 minutes");
    expect(posts()).toHaveLength(5);
    yield* board.advance("30 minutes");
    expect(posts()).toHaveLength(5);
    const row = (yield* outbox(bad.message.id))!;
    expect(row).toMatchObject({ status: "failed", attempts: 5 });
    expect(row.last_error).toBe("GitHub answered 403: Resource not accessible by personal access token");
    const failed = (yield* ada("events", { after: "cur_0", types: ["message.sync_failed"] })).events;
    expect(failed.map((e: any) => [e.messageId, e.payload.repo])).toEqual([[bad.message.id, "acme/web"]]);
    const shown = (yield* ada("read", { target: root })).messages.find((m: any) => m.id === bad.message.id);
    expect(shown.syncError).toBe(row.last_error);
    expect((yield* ada("sync.where", { id: bad.message.id })).delivery).toBe("failed");

    github.state.failComments = 0;
    yield* ada("reply", { id: root, text: "this one goes through" });
    yield* board.settle;
    const after = (yield* ada("read", { target: root })).messages.find((m: any) => m.id === bad.message.id);
    expect(after.syncError).toBeUndefined();
  }).pipe(Effect.scoped),
);

it.effect("a queued reply that's deleted, already on GitHub, no longer sent or unlinked isn't sent", () =>
  Effect.gen(function* () {
    const { bob, page, board, root, issue, send, outbox, posts, github } = yield* setup();
    github.state.failComments = 502;
    const deleted = yield* bob("reply", { id: root, text: "first try fails" });
    yield* board.settle;
    yield* bob("remove", { id: deleted.message.id });
    github.state.failComments = 0;
    yield* board.advance("30 seconds");
    expect(posts()).toHaveLength(1);
    expect((yield* outbox(deleted.message.id))!.status).toBe("dropped");

    // Its copy shows up first (as after a crash between send and record): it isn't sent twice.
    github.state.failComments = 502;
    const echoed = yield* bob("reply", { id: root, text: "sent but not recorded" });
    yield* board.settle;
    github.state.failComments = 0;
    yield* send("issue_comment", { action: "created", issue, comment: gh.comment(4242, 7, octo, `x <!-- board:${echoed.message.id} -->`) });
    yield* board.advance("30 seconds");
    expect(posts()).toHaveLength(2);
    expect((yield* outbox(echoed.message.id))!.status).toBe("done");

    // Turning sendReplies off drops what's queued.
    github.state.failComments = 502;
    const off = yield* bob("reply", { id: root, text: "queued, then replies turned off" });
    yield* board.settle;
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev", sendReplies: false });
    expect(yield* outbox(off.message.id)).toBeUndefined();
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev", sendReplies: true });
    yield* board.settle;

    // Unlinking drops it too; its workflow then finds nothing to send.
    const unlinked = yield* bob("reply", { id: root, text: "queued, then unlinked" });
    yield* board.settle;
    github.state.failComments = 0;
    const before = posts().length;
    yield* page.ada("sync.unlink", { repo: "acme/web" });
    yield* board.advance("5 minutes");
    expect(posts()).toHaveLength(before);
    expect(yield* outbox(unlinked.message.id)).toBeUndefined();
  }).pipe(Effect.scoped),
);

it.effect("editing or deleting a sent reply changes its comment on GitHub, best effort; mentions of GitHub users go out bare", () =>
  Effect.gen(function* () {
    const { bob, board, root, github, db } = yield* setup();
    const calls = () => github.state.calls.filter((c) => c.path.includes("/comments"));
    const out = yield* bob("reply", { id: root, text: "thanks @github/octocat" });
    yield* board.settle;
    const posted = calls().find((c) => c.method === "POST")!;
    expect(posted.body.body).toContain("thanks @octocat");
    expect(posted.body.body).not.toContain("@github/");
    const { external_id } = yield* db.one<{ external_id: number }>("SELECT external_id FROM sync_copies WHERE message_id = ?", out.message.id);

    github.state.calls.length = 0;
    yield* bob("edit", { id: out.message.id, text: "thanks again" });
    yield* board.settle;
    expect(calls().map((c) => [c.method, c.path])).toEqual([["PATCH", `/repos/acme/web/issues/comments/${external_id}`]]);
    expect(calls()[0]!.body.body).toContain("thanks again");

    github.state.down = true;
    const refused = yield* bob("edit", { id: out.message.id, text: "edit refused upstream" });
    yield* board.settle;
    github.state.down = false;
    expect(refused.message.text).toBe("edit refused upstream");
    expect((yield* board.logs).some((l) => String(l.message).includes(`Couldn't edit the GitHub copy of ${out.message.id}`))).toBe(true);

    github.state.calls.length = 0;
    yield* bob("remove", { id: out.message.id });
    yield* board.settle;
    expect(calls().map((c) => c.method)).toEqual(["DELETE"]);

    github.state.calls.length = 0;
    const local = yield* bob("reply", { id: root, text: "board only", noSync: true });
    yield* bob("edit", { id: local.message.id, text: "still board only" });
    yield* board.settle;
    expect(calls()).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("the hourly sweep restarts a reply whose workflow never ran", () =>
  Effect.gen(function* () {
    const { ada, board, root, outbox, posts, db } = yield* setup({ sendReplies: true }, { now: new Date("2026-12-20T10:00:00Z") });
    const stuck = yield* ada("reply", { id: root, text: "stuck", noSync: true });
    // As if it had been queued, and its workflow lost, before this hour.
    yield* db.run("INSERT INTO sync_outbox (message_id, provider, status, attempts, next_at, created_at, started_at) VALUES (?, 'github', 'pending', 0, 0, 0, 0)", stuck.message.id);
    yield* db.run("UPDATE messages SET no_sync = 0 WHERE id = ?", stuck.message.id);
    expect(posts()).toHaveLength(0);
    yield* board.advance("15 minutes");
    expect(posts()).toHaveLength(1);
    expect((yield* outbox(stuck.message.id))!.status).toBe("done");
  }).pipe(Effect.scoped),
);
