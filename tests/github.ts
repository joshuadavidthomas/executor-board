/**
 * The board as it runs, with GitHub faked as `apps/testing`'s HTTP client:
 * the REST calls sync makes (the account's check, repositories, webhooks,
 * the Vouch list, comments), and `deliver`, which signs a delivery with the
 * secret the board registered and posts it to the address the hook points
 * at, as GitHub does. Clef answers too, when a test links the classifier.
 *
 * No real GitHub account is involved: the board's `github` account is the
 * token `gh-token`, linked as `github#gh`.
 */
import { createHmac, randomUUID } from "node:crypto";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { app } from "../index.ts";
import { fakeClef } from "./clef.ts";
import { makeDb } from "../src/db.ts";
import { crew, MIGRATIONS, type Board } from "./harness.ts";

export const HOOK_SECRET = "hook-secret-from-executor";
export const BOT = { id: 9000, login: "board-bot", html_url: "https://github.com/board-bot" };

type Hook = { id: number; url: string; secret: string; events: string[] };
export type Call = { method: string; path: string; body: any };

const json = (body: unknown, status = 200) => (status === 204 ? new Response(null, { status }) : Response.json(body, { status }));
const notFound = () => json({ message: "Not Found" }, 404);

export const fakeGitHub = () => {
  const state = {
    repos: new Set(["acme/web"]),
    hooks: new Map<string, Hook[]>(),
    files: new Map<string, string>(),
    comments: new Map<number, { repo: string; number: number; body: string }>(),
    calls: [] as Call[],
    /** Answer comment posts with this status, such as 403. */
    failComments: 0,
    /** Answer every request with 500. */
    down: false,
    /** Refuse to register webhooks, as for a token without Webhooks access. */
    failHooks: false,
  };
  let nextId = 4000;
  const route = (method: string, path: string, body: any): Response => {
    if (state.down) return json({ message: "Server Error" }, 500);
    if (method === "GET" && path === "/user") return json(BOT);
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    if (!m) return notFound();
    const repo = m[1]!.toLowerCase();
    const rest = m[2] ?? "";
    if (!state.repos.has(repo)) return notFound();
    if (method === "GET" && rest === "") return json({ full_name: repo });
    const hooks = state.hooks.get(repo) ?? [];
    if (rest === "/hooks" && method === "POST") {
      if (state.failHooks) return json({ message: "Resource not accessible by personal access token" }, 403);
      if (hooks.some((h) => h.url === body.config.url)) return json({ message: "Validation Failed" }, 422);
      const hook = { id: nextId++, url: body.config.url, secret: body.config.secret, events: body.events };
      state.hooks.set(repo, [...hooks, hook]);
      return json({ id: hook.id, config: { url: hook.url } }, 201);
    }
    if (rest === "/hooks" && method === "GET") return json(hooks.map((h) => ({ id: h.id, config: { url: h.url } })));
    const hookId = /^\/hooks\/(\d+)$/.exec(rest)?.[1];
    if (hookId) {
      const hook = hooks.find((h) => h.id === Number(hookId));
      if (!hook) return notFound();
      if (method === "DELETE") state.hooks.set(repo, hooks.filter((h) => h !== hook));
      if (method === "PATCH") Object.assign(hook, { secret: body.config.secret, events: body.events });
      return json(method === "DELETE" ? null : { id: hook.id }, method === "DELETE" ? 204 : 200);
    }
    const file = /^\/contents\/(.+)$/.exec(rest)?.[1];
    if (file && method === "GET") {
      const text = state.files.get(`${repo}:${file}`);
      return text === undefined ? notFound() : json({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64"), sha: `sha-${text.length}` });
    }
    const issue = /^\/issues\/(\d+)\/comments$/.exec(rest)?.[1];
    if (issue && method === "POST") {
      if (state.failComments) return json({ message: "Resource not accessible by personal access token" }, state.failComments);
      const id = nextId++;
      state.comments.set(id, { repo, number: Number(issue), body: body.body });
      return json({ id, html_url: `https://github.com/${repo}/issues/${issue}#issuecomment-${id}` }, 201);
    }
    const comment = /^\/issues\/comments\/(\d+)$/.exec(rest)?.[1];
    if (comment) {
      const found = state.comments.get(Number(comment));
      if (!found) return notFound();
      if (method === "DELETE") state.comments.delete(Number(comment));
      if (method === "PATCH") found.body = body.body;
      return json(method === "DELETE" ? null : { id: Number(comment) }, method === "DELETE" ? 204 : 200);
    }
    return notFound();
  };
  const clef = fakeClef();
  const http = HttpClient.make((request, url, signal, fiber) =>
    Effect.gen(function* () {
      if (url.hostname !== "api.github.com") return yield* clef.http.execute(request);
      const raw = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : undefined;
      const body = raw ? JSON.parse(raw) : undefined;
      state.calls.push({ method: request.method, path: url.pathname, body });
      return HttpClientResponse.fromWeb(request, route(request.method, url.pathname, body));
    }),
  );
  return { state, http, clef };
};

export type FakeGitHub = ReturnType<typeof fakeGitHub>;

/** The board with GitHub faked. The `github` account is linked unless `linked` is false; the classifier only with `classifier`. */
export const makeGitHubBoard = (
  options: { linked?: boolean | "listed"; classifier?: boolean; settings?: Record<string, string>; now?: Date } = {},
) =>
  Effect.gen(function* () {
    const github = fakeGitHub();
    const board = yield* Testing.make(app, {
      migrations: MIGRATIONS,
      print: "errors",
      http: github.http,
      ...(options.now ? { now: options.now } : {}),
      settings: { GITHUB_HOOK_SECRET: HOOK_SECRET, ...options.settings },
      tokens: {
        "github#gh": "gh-token",
        ...(options.classifier ? { "classifier#cf": { token: "cf-token", fields: { accountId: "acct123", token: "cf-token" } } } : {}),
      },
    });
    // `"listed"`: Executor lists the account, but its link hook hasn't run yet.
    if (options.linked === undefined || options.linked === true) yield* board.link("github#gh");
    else if (options.linked === false) yield* board.endLink("github#gh");
    return { board, github };
  });

/**
 * Send a delivery to the board as GitHub would: to the address the repository's
 * hook points at, signed with its secret. Returns the board's status.
 */
export const deliver = (board: Board, github: FakeGitHub, event: string, payload: any, options: { id?: string; secret?: string } = {}) =>
  Effect.gen(function* () {
    const repo = String(payload.repository?.full_name ?? "").toLowerCase();
    const hook = (github.state.hooks.get(repo) ?? [])[0];
    if (!hook) return yield* Effect.die(new Error(`No webhook registered for ${repo}`));
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac("sha256", options.secret ?? hook.secret).update(body).digest("hex")}`;
    const response = yield* board.fetch(new URL(hook.url).pathname, {
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
          "x-github-event": event,
          "x-github-delivery": options.id ?? randomUUID(),
          "x-hub-signature-256": signature,
        },
        body,
      },
    });
    yield* board.settle;
    return response.status;
  });

/** GitHub payload builders for acme/web. */
export const gh = {
  repository: { full_name: "Acme/Web", default_branch: "main" },
  user: (id: number, login: string, type = "User") => ({ id, login, type }),
  issue: (number: number, user: { id: number; login: string }, extra: Record<string, unknown> = {}) => ({
    number,
    title: `Issue ${number}`,
    body: "Something broke",
    html_url: `https://github.com/acme/web/issues/${number}`,
    user,
    state: "open",
    labels: [],
    assignees: [],
    ...extra,
  }),
  comment: (id: number, number: number, user: { id: number; login: string }, body: string, extra: Record<string, unknown> = {}) => ({
    id,
    body,
    html_url: `https://github.com/acme/web/issues/${number}#issuecomment-${id}`,
    user,
    ...extra,
  }),
};

/**
 * A board with GitHub faked, ada (the admin) and bob, and acme/web linked to
 * `dev` from ada's page with `link`'s options. `send` delivers an event for
 * acme/web; `idOf` finds the board message a GitHub link names.
 */
export const syncBoard = (link: Record<string, unknown> = {}, options: Parameters<typeof makeGitHubBoard>[0] = {}) =>
  Effect.gen(function* () {
    const { board, github } = yield* makeGitHubBoard(options);
    const c = yield* crew(board, "ada", "bob");
    yield* c.page.ada("sync.link", { repo: "acme/web", channel: "dev", ...link });
    yield* board.settle;
    const db = makeDb(board.sql);
    const send = (event: string, payload: Record<string, unknown>, opts: { id?: string } = {}) =>
      deliver(board, github, event, { repository: gh.repository, ...payload }, opts);
    const idOf = (url: string) =>
      Effect.map(
        db.first<{ message_id: string }>(
          "SELECT message_id FROM sync_copies WHERE url = ? OR (kind IN ('issue', 'pull') AND url = ?)",
          url,
          url,
        ),
        (r) => r?.message_id,
      );
    /** Open issue `number` by `user` with an `author_association`; returns its thread's root id. */
    const openIssue = (number: number, user: { id: number; login: string; type?: string }, association = "NONE", extra: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const issue = gh.issue(number, user, { author_association: association, ...extra });
        yield* send("issues", { action: "opened", issue, sender: user });
        return { issue, id: (yield* idOf(issue.html_url))! };
      });
    return { board, github, db, send, idOf, openIssue, ...c };
  });
