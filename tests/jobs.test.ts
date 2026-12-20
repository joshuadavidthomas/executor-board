// The scheduled jobs (src/jobs.ts), driven by apps/testing's clock: prune on
// the hour, the upload sweep at half past, and the risk sweep, which runs
// only with the RISK_SWEEP setting on. The lease sweep's job is in
// task-lifecycle.test.ts.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb } from "../src/db.ts";
import { sweepOn } from "../src/jobs.ts";
import { codeOf, crew } from "./harness.ts";
import { makeClefBoard } from "./clef.ts";

const DAY = 24 * 60 * 60 * 1000;

it.effect("prune runs on the hour and drops task and inbox changes past 30 days", () =>
  Effect.gen(function* () {
    const { board } = yield* makeClefBoard({ now: new Date("2026-12-20T10:59:00Z") });
    const { ada } = yield* crew(board, "ada");
    const db = makeDb(board.sql);
    yield* ada("tasks.create", { channel: "work", text: "job" });
    yield* db.run("UPDATE events SET created_at = created_at - ?", 31 * DAY);
    const before = yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type LIKE 'task.%'");
    expect(before.n).toBeGreaterThan(0);
    yield* board.advance("30 seconds");
    expect((yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type LIKE 'task.%'")).n).toBe(before.n);
    yield* board.advance("30 seconds");
    expect((yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type LIKE 'task.%'")).n).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("the upload sweep runs at half past and removes uploads nobody attached within a day", () =>
  Effect.gen(function* () {
    const { board } = yield* makeClefBoard({ now: new Date("2026-12-20T10:29:00Z") });
    const { ada } = yield* crew(board, "ada");
    const db = makeDb(board.sql);
    const stale = yield* ada("files.upload", { name: "old.txt", base64: btoa("old") });
    const fresh = yield* ada("files.upload", { name: "new.txt", base64: btoa("new") });
    yield* db.run("UPDATE files SET created_at = created_at - ? WHERE id = ?", 2 * DAY, stale.id);
    expect((yield* ada("files.download", { id: stale.id })).base64).toBe(btoa("old"));
    yield* board.advance("1 minute");
    expect(codeOf(yield* ada("files.download", { id: stale.id }))).toBe("file_not_found");
    expect((yield* ada("files.download", { id: fresh.id })).base64).toBe(btoa("new"));
  }).pipe(Effect.scoped),
);

/** A scored task whose row is made pending again and long due, as if its workflow had stopped. */
const stranded = (options: Parameters<typeof makeClefBoard>[0]) =>
  Effect.gen(function* () {
    const { board, clef } = yield* makeClefBoard({ now: new Date("2026-12-20T10:00:00Z"), ...options });
    const { ada, page } = yield* crew(board, "ada");
    const db = makeDb(board.sql);
    yield* page.ada("risk.configure", { scope: "work", enforce: true });
    const task = yield* ada("tasks.create", { channel: "work", text: "Write the release notes" });
    yield* board.settle;
    const strand = (dueIn: number) =>
      Effect.gen(function* () {
        const now = (yield* db.one<{ t: number }>("SELECT MAX(created_at) AS t FROM events")).t;
        yield* db.run("UPDATE message_risk SET status = 'pending', attempts = 0, next_at = ? WHERE message_id = ?", now + dueIn, task.id);
      });
    const status = Effect.map(db.one<{ status: string }>("SELECT status FROM message_risk WHERE message_id = ?", task.id), (r) => r.status);
    return { board, clef, task, strand, status };
  });

it.effect("the risk sweep is off by default: a stranded revision stays pending", () =>
  Effect.gen(function* () {
    const { board, clef, strand, status } = yield* stranded({});
    expect(clef.calls).toHaveLength(1);
    yield* strand(-10 * 60_000);
    yield* board.advance("5 minutes");
    expect([yield* status, clef.calls.length]).toEqual(["pending", 1]);
  }).pipe(Effect.scoped),
);

it.effect("with RISK_SWEEP on, the sweep scores a stranded revision, once it's two minutes past due", () =>
  Effect.gen(function* () {
    const { board, clef, strand, status } = yield* stranded({ settings: { RISK_SWEEP: "on" } });
    yield* strand(0);
    yield* board.advance("1 minute");
    expect([yield* status, clef.calls.length]).toEqual(["pending", 1]);
    yield* board.advance("2 minutes");
    expect([yield* status, clef.calls.length]).toEqual(["scored", 2]);
  }).pipe(Effect.scoped),
);

it.effect("the sweep finds the account unlinked since the write, and records it as unlinked", () =>
  Effect.gen(function* () {
    const { board, clef, task, strand, status } = yield* stranded({ settings: { RISK_SWEEP: "on" } });
    yield* strand(-10 * 60_000);
    yield* board.unlink("classifier#cf");
    yield* board.advance("1 minute");
    expect([yield* status, clef.calls.length]).toEqual(["skipped", 1]);
    const label = yield* makeDb(board.sql).first<{ value: string }>("SELECT value FROM labels WHERE message_id = ? AND key = 'board.risk'", task.id);
    expect(label?.value).toBe("skipped");
  }).pipe(Effect.scoped),
);

it("RISK_SWEEP is on only when it says on", () => {
  expect([sweepOn("on"), sweepOn(" ON "), sweepOn("off"), sweepOn("yes"), sweepOn("")]).toEqual([true, true, false, false, false]);
});
