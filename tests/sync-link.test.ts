// Linking repositories, their webhooks at GitHub, and the board's GitHub
// account, with GitHub faked (tests/github.ts). From master's test-a 5
// (who sees and changes links). The webhook's address, signature, delivery
// ids and the account's link and unlink are new with apps 2.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { codeOf, crew } from "./harness.ts";
import { deliver, gh, HOOK_SECRET, makeGitHubBoard, syncBoard } from "./github.ts";

const octo = gh.user(1, "octocat");

it.effect("linking is the page's: it checks the repository, registers its webhook and reads its Vouch list", () =>
  Effect.gen(function* () {
    const { board, github } = yield* makeGitHubBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    expect(codeOf(yield* ada("sync.link", { repo: "acme/web", channel: "dev" }))).toBe("page_only");
    expect(codeOf(yield* page.ada("sync.link", { repo: "not a repo", channel: "dev" }))).toBe("invalid_repo");
    expect(codeOf(yield* page.ada("sync.link", { repo: "acme/web" }))).toBe("invalid_input");
    expect(codeOf(yield* page.ada("sync.link", { repo: "acme/web", channel: "dev", issues: "x" }))).toBe("invalid_input");
    expect(codeOf(yield* page.ada("sync.link", { repo: "acme/web", channel: "dev", trustPolicy: "trust-me" }))).toBe("invalid_input");
    const hidden = yield* page.ada("sync.link", { repo: "acme/private", channel: "dev" });
    expect(codeOf(hidden)).toBe("github_error");
    expect(hidden.message).toContain("doesn't show acme/private");

    const linked = yield* page.ada("sync.link", { repo: "https://github.com/Acme/Web.git", channel: "dev" });
    expect(linked.links[0]).toMatchObject({ repo: "acme/web", pulls: "dev", issues: "dev", sendReplies: false, trustPolicy: "vouch" });
    yield* board.settle;
    const [hook] = github.state.hooks.get("acme/web")!;
    expect(hook!.url).toMatch(/^http:\/\/app\.test\/webhooks\/github\/[0-9a-f]{32}$/);
    expect(hook!.secret).toBe(HOOK_SECRET);
    expect(hook!.events.sort()).toEqual(["issue_comment", "issues", "pull_request", "pull_request_review", "pull_request_review_comment", "push"]);
    const status = yield* ada("sync.list", {});
    expect(status).toMatchObject({ githubLinked: true, links: [{ repo: "acme/web", webhook: { registered: true }, vouch: { vouched: 0, denounced: 0 } }] });
    expect(status.links[0].vouch.fetchedAt).toBeDefined();
    expect((yield* ada("sync.list", { channel: "other" })).links).toEqual([]);

    // Relinking keeps the hook; agents can read the status, not change it.
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev", sendReplies: true });
    yield* board.settle;
    expect(github.state.hooks.get("acme/web")).toHaveLength(1);
    expect(codeOf(yield* bob("sync.unlink", { repo: "acme/web" }))).toBe("page_only");

    // Unlinking removes the hook at GitHub.
    const left = yield* page.ada("sync.unlink", { repo: "acme/web" });
    expect(left.links).toEqual([]);
    yield* board.settle;
    expect(github.state.hooks.get("acme/web")).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("a hook GitHub already has for the board's address is adopted, with the board's secret", () =>
  Effect.gen(function* () {
    const { board, github } = yield* makeGitHubBoard();
    const { page } = yield* crew(board, "ada");
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev" });
    yield* board.settle;
    const url = github.state.hooks.get("acme/web")![0]!.url;
    // The board forgot it (say, a link removed while GitHub was down), and the hook's secret is stale.
    github.state.hooks.set("acme/web", [{ id: 1, url, secret: "old", events: ["issues"] }]);
    yield* page.ada("sync.unlink", { repo: "acme/web" });
    yield* board.settle;
    github.state.hooks.set("acme/web", [{ id: 1, url, secret: "old", events: ["issues"] }]);
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev" });
    yield* board.settle;
    expect(github.state.hooks.get("acme/web")).toEqual([{ id: 1, url, secret: HOOK_SECRET, events: expect.arrayContaining(["push", "issues"]) }]);
  }).pipe(Effect.scoped),
);

it.effect("who sees and changes a link: sync where it syncs, read to see it", () =>
  Effect.gen(function* () {
    const { board } = yield* makeGitHubBoard();
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    yield* page.ada("channels.create", { path: "secret", private: true });
    yield* page.ada("sync.link", { repo: "acme/web", channel: "secret" });
    expect((yield* ada("sync.list", {})).links).toHaveLength(1);
    expect((yield* bob("sync.list", {})).links).toEqual([]);
    expect(codeOf(yield* page.bob("sync.link", { repo: "acme/other", channel: "lobby" }))).toBe("forbidden");
    yield* page.ada("access.grant", { to: "bob", scope: "lobby", can: ["sync"] });
    expect(codeOf(yield* page.bob("sync.link", { repo: "Acme/Web", channel: "lobby" }))).toBe("forbidden");
    expect((yield* ada("sync.list", {})).links[0].issues).toBe("secret");
    expect(codeOf(yield* page.bob("sync.unlink", { repo: "https://github.com/Acme/Web.git" }))).toBe("forbidden");
    yield* page.ada("sync.unlink", { repo: "https://github.com/Acme/Web" });
    expect((yield* ada("sync.list", {})).links).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("deliveries are verified and taken once; one for a repository that isn't linked changes nothing", () =>
  Effect.gen(function* () {
    const { board, github, send, ada, db, page } = yield* syncBoard();
    const issue = gh.issue(1, octo);
    expect(yield* send("issues", { action: "opened", issue }, { id: "d-1" })).toBe(204);
    expect(yield* send("issues", { action: "edited", issue: { ...issue, title: "Again" } }, { id: "d-1" })).toBe(204);
    const root = (yield* ada("read", { target: issue.html_url })).messages[0];
    expect(root.text.startsWith("**Issue 1**")).toBe(true);
    // Badly signed: refused before anything is read.
    expect(yield* deliver(board, github, "issues", { action: "opened", repository: gh.repository, issue: gh.issue(2, octo) }, { secret: "wrong" })).toBe(401);
    expect(codeOf(yield* ada("read", { target: gh.issue(2, octo).html_url }))).toBe("not_synced");
    // An unknown address.
    const response = yield* board.fetch("/webhooks/github/nope", { init: { method: "POST", headers: { "content-length": "2" }, body: "{}" } });
    expect(response.status).toBe(404);
    // Events the board doesn't sync, such as GitHub's ping, are taken and ignored.
    expect(yield* send("ping", { zen: "Keep it logically awesome." })).toBe(204);
    // A delivery for a repository that's no longer linked.
    yield* page.ada("sync.unlink", { repo: "acme/web" });
    github.state.hooks.set("acme/web", [{ id: 1, url: (yield* db.one<{ url: string }>("SELECT url FROM github_hooks")).url, secret: HOOK_SECRET, events: [] }]);
    yield* send("issues", { action: "opened", issue: gh.issue(3, octo) });
    expect((yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE re IS NULL")).n).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("with no GitHub account the board works and sync says so; unlinking the account removes its hooks", () =>
  Effect.gen(function* () {
    const none = yield* makeGitHubBoard({ linked: false });
    const c = yield* crew(none.board, "ada");
    expect((yield* c.ada("sync.list", {})).githubLinked).toBe(false);
    const refused = yield* c.page.ada("sync.link", { repo: "acme/web", channel: "dev" });
    expect(codeOf(refused)).toBe("github_not_linked");
    expect((yield* c.ada("post", { channel: "dev", text: "still a board" })).message.text).toBe("still a board");

    const { board, github, ada, send } = yield* syncBoard();
    const url = github.state.hooks.get("acme/web")![0]!.url;
    yield* board.unlink("github#gh");
    expect(github.state.hooks.get("acme/web")).toEqual([]);
    expect((yield* ada("sync.list", {})).links[0].webhook).toEqual({ registered: false, error: "The GitHub account that registered this webhook was unlinked" });
    // A delivery to the old address is gone.
    github.state.hooks.set("acme/web", [{ id: 1, url, secret: HOOK_SECRET, events: [] }]);
    const status = yield* send("issues", { action: "opened", issue: gh.issue(1, octo) });
    expect(status).toBe(404);

  }).pipe(Effect.scoped),
);

it.effect("an account's link registers the webhooks repositories lack, at the address Executor made for it", () =>
  Effect.gen(function* () {
    const { board, github } = yield* makeGitHubBoard({ linked: "listed" });
    const { ada, page } = yield* crew(board, "ada");
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev" });
    yield* board.settle;
    expect((yield* ada("sync.list", {})).links[0].webhook).toEqual({
      registered: false,
      error: "The GitHub account's webhook address isn't set up; link the account again",
    });
    yield* board.link("github#gh");
    expect(github.state.hooks.get("acme/web")![0]!.url).toMatch(/\/webhooks\/github\/[0-9a-f]{32}$/);
    expect((yield* ada("sync.list", {})).links[0].webhook).toEqual({ registered: true });
  }).pipe(Effect.scoped),
);

it.effect("the hourly sweep retries a webhook that failed to register", () =>
  Effect.gen(function* () {
    const { board, github } = yield* makeGitHubBoard({ now: new Date("2026-12-20T10:00:00Z") });
    const { ada, page } = yield* crew(board, "ada");
    github.state.failHooks = true;
    yield* page.ada("sync.link", { repo: "acme/web", channel: "dev" });
    yield* board.settle;
    expect((yield* ada("sync.list", {})).links[0].webhook).toEqual({
      registered: false,
      error: "GitHub answered 403: Resource not accessible by personal access token",
    });
    github.state.failHooks = false;
    yield* board.advance("14 minutes");
    expect((yield* ada("sync.list", {})).links[0].webhook.registered).toBe(false);
    yield* board.advance("1 minute");
    expect((yield* ada("sync.list", {})).links[0].webhook).toEqual({ registered: true });
    expect(github.state.hooks.get("acme/web")).toHaveLength(1);
  }).pipe(Effect.scoped),
);
