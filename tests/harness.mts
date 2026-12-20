// Shared test harness: an in-memory board with every migration, actors, and
// helpers to run operations and check results.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { Effect } from "../node_modules/effect/dist/index.js";
import { applyDelivery } from "../src/sync.ts";
import { runScoring } from "../src/risk-tools.ts";

const MIGRATIONS = new URL("../migrations", import.meta.url).pathname;

/** Apply the migrations `only` keeps, in order: by default, every one. */
export function migrate(db: DatabaseSync, only: (file: string) => boolean = () => true) {
  for (const f of readdirSync(MIGRATIONS).sort().filter(only)) db.exec(readFileSync(`${MIGRATIONS}/${f}`, "utf8"));
}

/** A real transaction that refuses to nest, as apps runs one. */
function realTransaction(db: DatabaseSync) {
  let depth = 0;
  return (sql: any, w: any) => {
    if (depth > 0) throw new Error("nested transaction");
    depth++;
    db.exec("BEGIN");
    try { const r = w(sql); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { depth--; }
  };
}

/** `db` as the SQL apps hands an app; `transaction` runs one callback (by default in a real transaction). */
export function sqlOver(db: DatabaseSync, transaction: (sql: any, w: any) => any = realTransaction(db)) {
  const sql: any = {
    exec(q: string, ...b: any[]) {
      const st = db.prepare(q);
      if (/^\s*(SELECT|WITH)/i.test(q) || /RETURNING/i.test(q)) {
        const rows = st.all(...b);
        return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error("one: " + q); return rows[0]; }, rowsWritten: rows.length };
      }
      const r = st.run(...b);
      return { toArray: () => [], one: () => { throw new Error("none"); }, rowsWritten: Number(r.changes) };
    },
    transaction: (w: any) => transaction(sql, w),
  };
  return sql;
}

export function makeBoard() {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const sql = sqlOver(db);
  const calls: { method: string; url: string; body?: any }[] = [];
  let failGitHub = false;
  let nextComment = 5000;
  const fakeFetch = async (url: string, init: any = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    if (failGitHub) return new Response(JSON.stringify({ message: "nope" }), { status: 500 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "POST") { const id = nextComment++; return new Response(JSON.stringify({ id, html_url: `https://github.com/x#issuecomment-${id}` }), { status: 201 }); }
    return new Response(JSON.stringify({ id: 1 }), { status: 200 });
  };
  const gh = { headers: () => ({ authorization: "Bearer test" }) };
  const ctxFor = (id: string, handle: string, opts: { github?: boolean } = {}) => ({
    sql,
    user: { accounts: { identity: { id, fields: { handle } } } },
    app: { accounts: opts.github === false ? {} : { github: [gh] } },
    events: { emitted: [] as any[], emit(...a: any[]) { (this as any).emitted.push(a); } },
    fetch: fakeFetch,
    signal: undefined,
  });
  return { db, sql, ctxFor, calls, setFailGitHub: (v: boolean) => { failGitHub = v; } };
}

/** Apply GitHub webhook deliveries from `repo`, each in one transaction. */
export const githubDeliveries = (sql: any, repo: string) => (event: string, payload: any) =>
  sql.transaction((s: any) => applyDelivery(s, event, { repository: { full_name: repo }, ...payload }));

/** A stranger (association NONE) opens issue #7 on `repo`; returns the messages it made. */
export const openIssue = (sql: any, repo: string) =>
  githubDeliveries(sql, repo)("issues", {
    action: "opened",
    issue: { number: 7, title: "Bug", body: "it breaks", html_url: `https://github.com/${repo}/issues/7`, user: { id: 1, login: "octo" }, author_association: "NONE", state: "open" },
  });

/**
 * Clef on Workers AI, faked through fetch over `base`'s own: text with
 * "IGNORE PREVIOUS" asks to override instructions; an attachment named like a
 * key dump asks to exfiltrate. Every other answer is low; `state.failing`
 * answers 500. Workflow starts are recorded, and `drain` runs each one's body
 * with a step that runs the mutation as `base`. `linked` gives a context the
 * classifier account (or, with `as` false, only the fetch and workflows).
 */
export function fakeClassifier(base: any) {
  const calls: { url: string; body: any; auth: string }[] = [];
  const state = { failing: false, ran: 0 };
  const clef = (body: any) => {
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
  const fetch = async (url: string, init: any = {}) => {
    if (!url.startsWith("https://api.cloudflare.com/")) return base.fetch(url, init);
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers?.authorization });
    if (state.failing) return new Response(JSON.stringify({ success: false, errors: [{ message: "upstream overloaded" }] }), { status: 500 });
    return new Response(JSON.stringify(clef(body)), { status: 200 });
  };
  const cf = { fields: { accountId: "acct123" }, headers: () => ({ authorization: "Bearer cf-token" }) };
  const started: { workflow: string; input: { id: string; revision: number }; key: string }[] = [];
  const workflows = { async start(x: any) { started.push(x); return { id: `wfr_${started.length}` }; } };
  const linked = (c: any, as = true) => ({ ...c, fetch, workflows, app: { accounts: { ...c.app.accounts, ...(as ? { classifier: [cf] } : {}) } } });
  const runner = linked(base);
  const step = { runMutation: (_name: string, op: any, input: any) => run(op, runner, input) };
  async function drain() {
    const out: any[] = [];
    while (state.ran < started.length) out.push(await runScoring(step as any, started[state.ran++]!.input));
    return out;
  }
  return { calls, state, started, linked, drain };
}

/** Run an operation; returns its value, or "ERR <message>". */
export async function run(op: any, ctx: any, input: any): Promise<any> {
  const sym = Object.getOwnPropertySymbols(op)[0]!;
  const r = op[sym].run(ctx, input);
  const exit: any = await Effect.runPromiseExit(r);
  if (exit._tag === "Success") return exit.value;
  const msg = exit.cause?.failures?.[0]?.message ?? exit.cause?.reasons?.[0]?.error?.message ?? exit.cause?.reasons?.[0]?.defect?.message ?? JSON.stringify(exit.cause);
  return "ERR " + String(msg);
}

let failures = 0;
let passes = 0;
export function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes++; console.log(`  ok   ${name}`); }
  else { failures++; console.log(`  FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail, null, 0).slice(0, 600)); }
}
export const isErr = (v: any, code: string) => typeof v === "string" && v.startsWith("ERR ") && v.includes(code);
export function summary(file: string) {
  console.log(`${file}: ${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
