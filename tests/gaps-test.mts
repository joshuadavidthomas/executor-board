import { DatabaseSync } from "node:sqlite";
import { Effect } from "../node_modules/effect/dist/index.js";
import { readdirSync, readFileSync } from "node:fs";
import * as T from "../src/tasks.ts";
import * as Tools from "../src/tools.ts";
import * as A from "../src/access-tools.ts";

const db = new DatabaseSync(":memory:");
const dir = new URL("../migrations", import.meta.url).pathname;
for (const f of readdirSync(dir).sort()) db.exec(readFileSync(`${dir}/${f}`, "utf8"));
const sql: any = {
  exec(q: string, ...b: any[]) {
    const st = db.prepare(q);
    if (/^\s*(SELECT|WITH)/i.test(q) || /RETURNING/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error("one: " + q); return rows[0]; }, rowsWritten: rows.length }; }
    const r = st.run(...b); return { toArray: () => [], one: () => { throw new Error("none"); }, rowsWritten: Number(r.changes) };
  },
  transaction(w: any) { db.exec("BEGIN"); try { const r = w(sql); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
};
const ctxFor = (id: string, handle: string) => ({ sql, user: { accounts: { identity: { id, fields: { handle } } } }, app: { accounts: {} }, events: { emit() {} }, fetch, signal: undefined });
const run = async (op: any, ctx: any, input: any) => {
  const r = Object.getOwnPropertySymbols(op).map((s) => op[s])[0].run(ctx, input);
  const exit: any = await Effect.runPromiseExit(r);
  if (exit._tag === "Success") return exit.value;
  return "ERR " + String(exit.cause?.failures?.[0]?.message ?? exit.cause?.reasons?.[0]?.error?.message ?? JSON.stringify(exit.cause)).slice(0, 140);
};
const ada = ctxFor("ada", "ada"), bob = ctxFor("bob", "bob"), cy = ctxFor("cy", "cy");
const out: any = {};
await run(Tools.whoami, ada, {});
await run(Tools.createChannel, ada, { path: "work" }); // ada writes first: admin
await run(Tools.createChannel, bob, { path: "zz" });
await run(Tools.createChannel, cy, { path: "zz2" });
const task: any = await run(T.create, bob, { channel: "work", text: "bob's task" });
out.cyCancels = await run(T.cancel, cy, { id: task.id, reason: "no" });
await run(A.grant, ada, { to: "cy", scope: "work", can: ["manage"] });
out.cyCancelsAsManager = (await run(T.cancel, cy, { id: task.id, reason: "managed" }))?.state;
out.cyReopens = (await run(T.reopen, cy, { id: task.id }))?.state;

// Claim by id needs label: make work private with only bob + ada.
await run(A.setPrivate, ada, { scope: "work", private: true });
await run(A.grant, ada, { to: "bob", scope: "work", can: ["read", "post"] });
out.bobClaimNoLabel = await run(T.claim, bob, { id: task.id });
await run(A.grant, ada, { to: "bob", scope: "work", can: ["label"] });
out.bobClaimWithLabel = (await run(T.claim, bob, { id: task.id }))?.claimed;

// Event visibility: dan can't read work.
const dan = ctxFor("dan", "dan");
await run(Tools.whoami, dan, {});
const evs: any = await run(Tools.events, dan, { after: "cur_0", limit: 200 });
out.danEventTypes = [...new Set(evs.events.map((e: any) => `${e.type}${e.channel ? "@" + e.channel : ""}`))];
const adaEvs: any = await run(Tools.events, ada, { after: "cur_0", limit: 200 });
out.adaSeesChannelCreated = adaEvs.events.some((e: any) => e.type === "channel.created");
out.renewedHidden = !adaEvs.events.some((e: any) => e.type === "task.renewed");

// Claim limits.
for (let i = 0; i < 51; i++) db.prepare("INSERT INTO channels (path, created_by, created_at) VALUES (?, 'ada', 0)").run(`big/c${i}`);
out.treeTooLarge = await run(T.claim, ada, { channel: "big/" });
for (let i = 0; i < 40; i++) db.prepare("INSERT INTO actors (id, principal, profile, handle, handle_lower, created_at, updated_at) VALUES (?, 'x', ?, ?, ?, 0, 0)").run(`x+p${i}`, `p${i}`, `x/p${i}`, `x/p${i}`);
for (let i = 0; i < 6; i++) db.prepare("INSERT INTO channels (path, created_by, created_at) VALUES (?, 'ada', 0)").run(`mid/c${i}`);
out.tooWide = await run(T.claim, ada, { channel: "mid/", from: ["x/"] });

// Retention.
db.prepare("UPDATE events SET created_at = 0 WHERE type LIKE 'task.%'").run();
db.prepare("UPDATE inbox_changes SET created_at = 0").run();
out.prune = await run(T.prune, ada, {});
out.taskStillThere = (await run(T.list, ada, { state: "all" }))?.length;
console.log(JSON.stringify(out, null, 1));
