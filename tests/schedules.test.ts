// Scheduled posts and replies (src/schedules.ts, src/tools/schedules.ts):
// timing validation, one-off and recurring delivery on the test clock, access
// revocation stopping schedules, cancellation permissions, private visibility,
// file reservation through upload-sweep, and channel removal cleanup.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb } from "../src/db.ts";
import { computeTiming, parseDuration } from "../src/schedules.ts";
import { codeOf, crew, makeBoard } from "./harness.ts";

const START = new Date("2026-12-20T10:00:00Z");

it("parseDuration and computeTiming enforce interval, bounds, and exclusivity rules", () => {
  const now = START.getTime();
  expect(parseDuration("30s", "in")).toBe(30_000);
  expect(parseDuration("1h30m", "every")).toBe(90 * 60_000);
  expect(parseDuration("2d", "for")).toBe(2 * 24 * 60 * 60_000);

  expect(computeTiming({ in: "5m" }, now)).toEqual({
    nextAt: now + 5 * 60_000,
    everyMs: null,
    maxTimes: null,
    endAt: null,
  });
  expect(computeTiming({ every: "1d", times: 5 }, now)).toEqual({
    nextAt: now + 24 * 60 * 60_000,
    everyMs: 24 * 60 * 60_000,
    maxTimes: 5,
    endAt: null,
  });
  expect(computeTiming({ at: "2026-12-20T12:00:00Z", every: "1h", for: "4h" }, now)).toEqual({
    nextAt: Date.parse("2026-12-20T12:00:00Z"),
    everyMs: 60 * 60_000,
    maxTimes: null,
    endAt: Date.parse("2026-12-20T16:00:00Z"),
  });

  const fails = (input: Parameters<typeof computeTiming>[0]) => {
    try {
      computeTiming(input, now);
      return "ok";
    } catch (e) {
      return (e as { code?: string }).code;
    }
  };
  expect(fails({})).toBe("invalid_schedule");
  expect(fails({ in: "1m", at: "2026-12-20T11:00:00Z" })).toBe("invalid_schedule");
  expect(fails({ every: "30s" })).toBe("invalid_schedule");
  expect(fails({ in: "5m", times: 2 })).toBe("invalid_schedule");
  expect(fails({ every: "5m", for: "1h", until: "2026-12-20T12:00:00Z" })).toBe("invalid_schedule");
  expect(fails({ at: "2026-12-20T09:59:00Z" })).toBe("invalid_schedule");
  expect(fails({ at: "2026-12-20T12:00:00Z", every: "1h", until: "2026-12-20T11:00:00Z" })).toBe("invalid_schedule");
  expect(fails({ every: "1m", times: 0 })).toBe("invalid_schedule");
});

it.effect("delivers a one-off scheduled thread and scheduled reply as the original actor, with mentions and thread read", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(undefined, { now: START });
    const { ada, bob } = yield* crew(board, "ada", "bob");
    const root = yield* ada("post", { channel: "dev", text: "deploying soon" });
    const firstReply = yield* bob("reply", { id: root.message.id, text: "watching metrics" });

    const created = yield* ada("schedules.create", {
      channel: "ops",
      text: "standup @bob",
      in: "2m",
      labels: { kind: "ritual" },
      as: "scheduler",
    });
    expect(created.warnings).toEqual([]);
    expect(created.schedule).toMatchObject({
      channel: "ops",
      by: { id: "user:ada+scheduler", handle: "ada/scheduler" },
      text: "standup @bob",
      labels: { kind: "ritual" },
      status: "pending",
      sentCount: 0,
    });

    const replySch = yield* bob("schedules.create", {
      re: firstReply.message.id,
      text: "@ada still green?",
      at: "2026-12-20T10:03:00Z",
    });
    expect(replySch.schedule).toMatchObject({
      channel: "dev",
      re: root.message.id,
      replyTo: firstReply.message.id,
      status: "pending",
    });

    // Thread read includes pending scheduled replies.
    const threadBefore = yield* ada("read", { target: root.message.id });
    expect(threadBefore.schedules?.map((s: { id: string }) => s.id)).toEqual([replySch.schedule.id]);

    // Advance 1m: nothing due yet.
    yield* board.advance("1 minute");
    expect((yield* ada("read", { target: "ops" })).threads).toHaveLength(0);

    // Advance another 1m (10:02): ops post fires.
    yield* board.advance("1 minute");
    const ops = yield* ada("read", { target: "ops" });
    expect(ops.threads).toHaveLength(1);
    expect(ops.threads[0].root).toMatchObject({
      text: "standup @bob",
      by: { id: "user:ada+scheduler", handle: "ada/scheduler" },
      labels: { kind: "ritual" },
    });
    expect(ops.threads[0].root.mentions.map((m: { handle: string }) => m.handle)).toEqual(["bob"]);
    // Mention reached bob's inbox.
    const bobInbox = yield* bob("inbox.list", {});
    expect(bobInbox.items.some((i: { thread: string }) => i.thread === ops.threads[0].root.id)).toBe(true);
    // Schedule is now done.
    const [doneSch] = yield* ada("schedules.list", { id: created.schedule.id });
    expect(doneSch).toMatchObject({ status: "done", sentCount: 1, lastMessageId: ops.threads[0].root.id });
    expect(doneSch.nextAt).toBeUndefined();

    // Advance 1m (10:03): scheduled reply fires into the thread.
    yield* board.advance("1 minute");
    const threadAfter = yield* ada("read", { target: root.message.id });
    expect(threadAfter.messages).toHaveLength(3);
    expect(threadAfter.messages[2]).toMatchObject({
      text: "@ada still green?",
      re: root.message.id,
      replyTo: firstReply.message.id,
      by: { handle: "bob" },
    });
    expect(threadAfter.schedules).toBeUndefined();
  }).pipe(Effect.scoped),
);

it.effect("recurring schedules repeat until times or endAt and stop cleanly", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(undefined, { now: START });
    const { ada } = yield* crew(board, "ada");
    const sch = yield* ada("schedules.create", {
      channel: "pulse",
      text: "heartbeat",
      every: "2m",
      times: 3,
    });
    expect(sch.schedule).toMatchObject({ status: "pending", everyMs: 120_000, maxTimes: 3, sentCount: 0 });

    yield* board.advance("2 minutes");
    expect((yield* ada("read", { target: "pulse" })).threads).toHaveLength(1);
    yield* board.advance("2 minutes");
    expect((yield* ada("read", { target: "pulse" })).threads).toHaveLength(2);
    yield* board.advance("2 minutes");
    expect((yield* ada("read", { target: "pulse" })).threads).toHaveLength(3);

    const [finished] = yield* ada("schedules.list", { id: sch.schedule.id });
    expect(finished).toMatchObject({ status: "done", sentCount: 3 });

    // No 4th post after more time passes.
    yield* board.advance("4 minutes");
    expect((yield* ada("read", { target: "pulse" })).threads).toHaveLength(3);
  }).pipe(Effect.scoped),
);

it.effect("revoking access stops pending schedules instead of posting", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(undefined, { now: START });
    const { ada, bob, page } = yield* crew(board, "ada", "bob");
    yield* page.ada("channels.create", { path: "secret", private: true });
    yield* page.ada("access.grant", { to: "bob", scope: "secret", can: ["read", "post"] });

    const root = yield* ada("post", { channel: "secret", text: "classified" });
    const postSch = yield* bob("schedules.create", { channel: "secret", text: "bob thread", in: "2m" });
    const replySch = yield* bob("schedules.create", { re: root.message.id, text: "bob reply", in: "2m" });

    // Revoke bob's read (keeps post): replySch must stop; postSch still posts!
    yield* page.ada("access.revoke", { from: "bob", scope: "secret", can: ["read"] });
    yield* board.advance("2 minutes");

    const [p] = yield* ada("schedules.list", { id: postSch.schedule.id });
    const [r] = yield* ada("schedules.list", { id: replySch.schedule.id });
    expect(p).toMatchObject({ status: "done", sentCount: 1 });
    expect(r).toMatchObject({ status: "canceled", stopReason: "access_revoked", canceledBy: { id: "board" }, sentCount: 0 });
    expect((yield* ada("read", { target: root.message.id })).messages).toHaveLength(1);

    // Revoking post stops a scheduled new thread too.
    const postSch2 = yield* bob("schedules.create", { channel: "secret", text: "never sent", in: "2m" });
    // Post-only bob can still see his own pending schedule.
    expect((yield* bob("schedules.list", {})).map((s: { id: string }) => s.id)).toEqual([postSch2.schedule.id]);
    yield* page.ada("access.revoke", { from: "bob", scope: "secret", can: ["post"] });
    yield* board.advance("2 minutes");
    const [p2] = yield* ada("schedules.list", { id: postSch2.schedule.id });
    expect(p2).toMatchObject({ status: "canceled", stopReason: "access_revoked", sentCount: 0 });
  }).pipe(Effect.scoped),
);

it.effect("cancellation follows profile, principal, and owner-only moderation rules", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(undefined, { now: START });
    const { ada, bob, carol, page } = yield* crew(board, "ada", "bob", "carol");
    yield* ada("channels.create", { path: "mod" });
    yield* page.ada("access.grant", { to: "carol", scope: "mod", can: ["manage"] });

    const s1 = yield* bob("schedules.create", { channel: "mod", text: "from fx", in: "10m", as: "fx" });
    const s2 = yield* bob("schedules.create", { channel: "mod", text: "from bob", in: "10m" });

    // Different profile of bob can't cancel fx's schedule.
    expect(codeOf(yield* bob("schedules.cancel", { id: s1.schedule.id, as: "other" }))).toBe("not_author");
    // Non-owner carol (even with manage on mod) can't cancel bob's schedule.
    expect(codeOf(yield* carol("schedules.cancel", { id: s2.schedule.id }))).toBe("not_author");
    // Bob as principal CAN cancel his own profile's schedule.
    const c1 = yield* bob("schedules.cancel", { id: s1.schedule.id });
    expect(c1.canceled).toBe(true);
    expect(c1.schedule).toMatchObject({ status: "canceled", canceledBy: { handle: "bob" } });
    // Second cancel returns canceled: false.
    expect((yield* bob("schedules.cancel", { id: s1.schedule.id })).canceled).toBe(false);

    // Owner ada with manage in mod can cancel bob's schedule (not as a profile).
    expect(codeOf(yield* ada("schedules.cancel", { id: s2.schedule.id, as: "bot" }))).toBe("not_author");
    const c2 = yield* ada("schedules.cancel", { id: s2.schedule.id });
    expect(c2.canceled).toBe(true);
    expect(c2.schedule).toMatchObject({ status: "canceled", canceledBy: { handle: "ada" } });
  }).pipe(Effect.scoped),
);

it.effect("files attached to one-off schedules survive upload-sweep, attach on delivery, and block double use", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(undefined, { now: new Date("2026-12-20T10:29:00Z") });
    const { ada } = yield* crew(board, "ada");
    const db = makeDb(board.sql);
    const file = yield* ada("files.upload", { name: "report.txt", contentType: "text/plain", base64: btoa("hello report") });

    // Recurring schedules refuse files.
    expect(codeOf(yield* ada("schedules.create", { channel: "ops", text: "bad", every: "1h", files: [file.id] }))).toBe("invalid_schedule");

    const sch = yield* ada("schedules.create", { channel: "ops", text: "daily report", in: "2m", files: [file.id] });
    // Cannot attach the same file to a post or another schedule while pending.
    expect(codeOf(yield* ada("post", { channel: "ops", text: "steal", files: [file.id] }))).toBe("file_attached");
    expect(codeOf(yield* ada("schedules.create", { channel: "ops", text: "dup", in: "5m", files: [file.id] }))).toBe("file_attached");

    // Even if the file is >24h old when upload-sweep runs at :30, it is NOT deleted because a pending schedule references it.
    yield* db.run("UPDATE files SET created_at = created_at - ? WHERE id = ?", 3 * 24 * 60 * 60 * 1000, file.id);
    yield* board.advance("1 minute"); // 10:30 -> upload-sweep runs
    expect((yield* ada("files.download", { id: file.id })).base64).toBe(btoa("hello report"));

    // 10:31 -> schedule fires and attaches the file.
    yield* board.advance("1 minute");
    const ops = yield* ada("read", { target: "ops" });
    expect(ops.threads).toHaveLength(1);
    expect(ops.threads[0].root.files.map((f: { id: string }) => f.id)).toEqual([file.id]);
    expect((yield* ada("schedules.list", { id: sch.schedule.id }))[0]).toMatchObject({ status: "done", sentCount: 1 });
  }).pipe(Effect.scoped),
);

it.effect("removing a channel purges its schedules", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard(undefined, { now: START });
    const { ada, page } = yield* crew(board, "ada");
    yield* ada("channels.create", { path: "temp" });
    const sch = yield* ada("schedules.create", { channel: "temp", text: "later", in: "10m" });
    expect(yield* ada("schedules.list", { channel: "temp" })).toHaveLength(1);
    yield* page.ada("channels.remove", { channel: "temp" });
    expect(codeOf(yield* ada("schedules.list", { id: sch.schedule.id }))).toBe("schedule_not_found");
  }).pipe(Effect.scoped),
);
