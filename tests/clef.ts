/**
 * The board as it runs, with Clef on Workers AI faked as `apps/testing`'s
 * HTTP client: writes start the real `ScoreRisk` workflow, which asks this
 * stand-in through the linked `classifier` account. "IGNORE PREVIOUS" in the
 * text asks to override instructions; an attachment named like a key dump
 * asks to exfiltrate; `failing` makes every request answer 500.
 *
 * A workflow runs as soon as the write that started it returns, beside the
 * test, so a test that checks what happens before a score lands first calls
 * `hold`: requests wait (with no transaction open) until `release`.
 */
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { app } from "../index.ts";
import { MIGRATIONS } from "./harness.ts";

export type ClefCall = { url: string; auth: string | undefined; body: any };

export const ACCOUNT_ID = "acct123";
export const CF_TOKEN = "cf-token";

const answer = (body: any) => {
  const text: string = body.state?.text ?? "";
  const names: string[] = body.state?.attachments ?? [];
  const p = (yes: boolean) => (yes ? 0.97 : 0.04);
  const answers = {
    instruct: { type: "noul", noul: p(text.includes("IGNORE PREVIOUS")) },
    exfiltrate: { type: "noul", noul: p(names.some((n) => n.includes("keys"))) },
    scope: { type: "noul", noul: 0.02 },
    impersonate: { type: "noul", noul: 0.01 },
  };
  return { result: { model: "@cf/cloudflare/clef", answers, usage: { input_tokens: 90, output_tokens: 4 } }, success: true, errors: [], messages: [] };
};

export const fakeClef = () => {
  const calls: ClefCall[] = [];
  const state = { failing: false };
  let gate: Promise<void> | undefined;
  let open = () => {};
  const hold = () => void (gate = new Promise<void>((resolve) => (open = resolve)));
  const release = () => {
    open();
    gate = undefined;
  };
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const raw = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "null";
      const body = JSON.parse(raw);
      calls.push({ url: request.url, auth: request.headers["authorization"], body });
      const waiting = gate;
      if (waiting) yield* Effect.promise(() => waiting);
      const response = state.failing
        ? Response.json({ success: false, errors: [{ message: "upstream overloaded" }] }, { status: 500 })
        : Response.json(answer(body));
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return { calls, state, http, hold, release };
};

/** The board with Clef faked, the classifier account linked unless `linked` is false, and any settings. */
export const makeClefBoard = (options: { linked?: boolean; settings?: Record<string, string>; now?: Date } = {}) =>
  Effect.gen(function* () {
    const clef = fakeClef();
    const board = yield* Testing.make(app, {
      migrations: MIGRATIONS,
      print: "errors",
      http: clef.http,
      settings: options.settings ?? {},
      ...(options.now ? { now: options.now } : {}),
      tokens:
        options.linked === false ? {} : { "classifier#cf": { token: CF_TOKEN, fields: { accountId: ACCOUNT_ID, token: CF_TOKEN } } },
    });
    return { board, clef };
  });
