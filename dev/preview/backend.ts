// Dev-only: the board's real app (index.ts) under `apps/testing`, with a fake
// risk classifier and a fake GitHub (tests/github.ts), as the preview's backend. The page's calls go through the
// app's own route as a person at its address (`kind: "request"`); the seed's
// agent writes go over MCP with a profile, as an agent's would.
import { CALL_HEADER } from "apps/contract";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { makeDb } from "../../src/db.ts";
import { deliver, fakeGitHub } from "../../tests/github.ts";
import { makeScoredBoard } from "../../tests/scoring.ts";
import { seed } from "./seed.ts";

const REQUEST = JSON.stringify({ invocation: "preview", via: "request", reference: null, kind: "request", name: "POST /api/tools" });

export type World = Awaited<ReturnType<typeof makeWorld>>;

/** A board: seeded with demo data, or empty for empty states. */
export async function makeWorld(seeded: boolean) {
  const scope = Effect.runSync(Scope.make());
  // apps/testing runs on Effect's TestClock; the preview keeps it at the real time (`catchUp`).
  const clock = await Effect.runPromise(Layer.buildWithScope(TestClock.layer(), scope));
  const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(Effect.provideContext(effect, clock));
  // GitHub, faked: the board's account is linked, and acme/web keeps a Vouch list.
  const github = fakeGitHub();
  github.state.files.set("acme/web:VOUCHED.td", "# Vouched by the maintainers\nlena-k\n-wallet-promo-bot Opened forty issues advertising a crypto wallet\n");
  const testing = { http: github.http, tokens: { "github#gh": "gh-token" }, settings: { GITHUB_HOOK_SECRET: "preview-hook-secret" } };
  const { board, drain } = await run(Scope.provide(makeScoredBoard(testing), scope));
  await run(board.link("github#gh"));
  /** Move the board's clock to now, running whatever came due (lease expiries, snoozes ending). */
  const catchUp = () => run(Effect.flatMap(Effect.clockWith((c) => c.currentTimeMillis), (at) => board.advance(Math.max(0, Date.now() - at))));
  const readOnly = new Set(
    (await run(board.listTools({ as: "josh" }))).filter((t) => t.annotations.readOnlyHint === true).map((t) => t.name),
  );

  /** A request from the page, as `user`: the route answers as it would on Executor. */
  async function page(user: string, name: string, body: string): Promise<Response> {
    await catchUp();
    const init = { method: "POST", headers: { "content-type": "application/json", [CALL_HEADER]: REQUEST }, body };
    const response = await run(board.fetch(`/api/tools/${name}`, { as: user, init }));
    // Score whatever the write queued, as the app's workflow does on Executor.
    await run(drain);
    return response;
  }

  /** A download or restore from the page (`/api/export`, `/api/import`), as `user`, passed through as it comes. */
  async function file(user: string, method: string, path: string, type: string | undefined, body: Uint8Array | undefined): Promise<Response> {
    await catchUp();
    const headers: Record<string, string> = { [CALL_HEADER]: REQUEST };
    if (type) headers["content-type"] = type;
    const init: RequestInit = { method, headers, ...(body ? { body: body as BodyInit } : {}) };
    const response = await run(board.fetch(path, { as: user, init }));
    await run(drain);
    return response;
  }

  /** A page call for the seed: its result, or a throw with the board's refusal. */
  async function asPage(user: string, name: string, input: unknown): Promise<any> {
    const response = await page(user, name, JSON.stringify(input));
    const body = await response.json();
    if (!response.ok) throw new Error(`${name}: ${body.code}: ${body.message}`);
    return body;
  }

  /** An agent's call over MCP; writes name a profile with `as`, or `asUser`. */
  async function asAgent(user: string, name: string, input: Record<string, unknown>): Promise<any> {
    await catchUp();
    const args = readOnly.has(name) || "as" in input ? input : { asUser: true, ...input };
    const result = await run(board.callTool(name, args, { as: user }));
    await run(drain);
    if (result.isError) throw new Error(`${name}: ${result.text}`);
    return result.structured;
  }

  /** A GitHub delivery for a linked repository, signed and sent to its webhook as GitHub would. */
  async function fromGitHub(event: string, payload: Record<string, unknown>): Promise<void> {
    await catchUp();
    await run(deliver(board, github, event, payload));
    await run(drain);
  }

  const sql = (query: string, ...params: Array<string | number | null>) => run(makeDb(board.sql).all<any>(query, ...params));
  const world = { page, file, asPage, asAgent, fromGitHub, sql, isWrite: (name: string) => !readOnly.has(name), close: () => run(Scope.close(scope, Exit.void)) };
  if (seeded) await seed(world);
  return world;
}
