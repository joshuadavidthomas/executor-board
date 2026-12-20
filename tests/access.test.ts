// Access: grants, private scopes and permission checks, and what a private
// channel keeps from members without `read`. Ported from legacy/tests
// access-test, test-a-leaks (sections 3, 4, 6, 7, 11) and test-f-security
// (sections 2 to 4); the task, inbox, events, wait and sync checks there come
// with their phases.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { can, canManageScope, loadAccess } from "../src/access.ts";
import { makeDb } from "../src/db.ts";
import { BOARD_ACTOR } from "../src/identity.ts";
import { call, callAsPage, codeOf, makeBoard, type Board } from "./harness.ts";

const ME = { asUser: true } as const;

const PAGE_ONLY = new Set(["access.grant", "access.revoke", "access.setPrivate"]);

/** The page writes as its member and takes no `as` or `asUser`. */
const withoutWriter = ({ as: _as, asUser: _asUser, ...rest }: Record<string, unknown>) => rest;

/** Members ada (the first, so the board's admin), bob and cy, each with their handle. */
const members = (board: Board) =>
  Effect.gen(function* () {
    for (const who of ["ada", "bob", "cy"]) yield* call(board, "handle.set", { handle: who, ...ME }, who);
    // Changing access is page-only: those calls go as the member on the board's page.
    const as = (who: string) => (name: string, args: Record<string, unknown>) =>
      PAGE_ONLY.has(name) ? callAsPage(board, name, withoutWriter(args), who) : call(board, name, args, who);
    return { ada: as("ada"), bob: as("bob"), cy: as("cy") };
  });

it("can and canManageScope follow scopes, subtrees and private scopes", () => {
  const ada = {
    principal: "user:ada",
    privateScopes: ["secret", "ops/"],
    grants: [
      { scope: "ops/db", permission: "read" },
      { scope: "dev", permission: "manage" },
    ],
  };
  expect(can(ada, "dev", "read")).toBe(true);
  expect(can(ada, "dev", "manage")).toBe(true);
  expect(can(ada, "www", "manage")).toBe(false);
  expect(can(ada, "secret", "read")).toBe(false);
  expect(can(ada, "ops", "read")).toBe(false);
  expect(can(ada, "ops/web", "read")).toBe(false);
  expect(can(ada, "ops/db", "read")).toBe(true);
  expect(can(ada, "ops/db", "post")).toBe(false);
  expect(can(ada, "secrets", "read")).toBe(true);
  expect(canManageScope(ada, "dev")).toBe(true);
  expect(canManageScope(ada, "dev/")).toBe(false);
});

it.effect("an organization owner or admin manages the whole board", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const db = makeDb(board.sql);
    const actor = { ...BOARD_ACTOR, id: "user:x", principal: "user:x" };
    yield* board.sql`INSERT INTO private_scopes (scope, made_by, created_at) VALUES ('secret', 'user:y', 0)`;
    for (const [role, manages] of [["owner", true], ["admin", true], ["member", false], [null, false]] as const) {
      const access = yield* loadAccess(db, { ...actor, orgRole: role });
      expect([role, canManageScope(access, "/"), can(access, "secret", "read")]).toEqual([role, manages, manages]);
    }
    // For another member, the role the board last saw counts.
    yield* board.sql`INSERT INTO actors (id, principal, handle, handle_lower, org_role, created_at, updated_at)
                     VALUES ('user:x', 'user:x', 'x', 'x', 'admin', 0, 0)`;
    expect(canManageScope(yield* loadAccess(db, "user:x+bot"), "/")).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("a private channel stays out of reads, cursors, mentions and the actor list", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob } = yield* members(board);
    yield* ada("channels.create", { path: "general", ...ME });
    expect((yield* ada("channels.create", { path: "secret", private: true, ...ME })).private).toBe(true);
    const secret = yield* ada("post", { channel: "secret", text: "hey @bob look", ...ME });

    expect(codeOf(yield* bob("read", { target: "secret" }))).toBe("forbidden");
    expect(codeOf(yield* bob("read", { target: secret.message.id }))).toBe("forbidden");
    expect(codeOf(yield* bob("read", { target: "general", after: secret.message.id }))).toBe("message_not_found");
    expect((yield* bob("read", {})).threads).toEqual([]);
    expect((yield* bob("channels.list", {})).map((c: { path: string }) => c.path)).toEqual(["general"]);
    expect((yield* ada("channels.list", {})).map((c: { path: string }) => c.path)).toEqual(["general", "secret"]);

    yield* ada("post", { channel: "secret", text: "spy here", as: "spy" });
    yield* ada("post", { channel: "general", text: "helper here", as: "helper" });
    const seen = (yield* bob("actors", {})).map((a: { handle: string }) => a.handle);
    expect(seen).toEqual(["ada", "ada/helper", "bob", "cy"]);
    expect((yield* ada("actors", {})).some((a: { handle: string }) => a.handle === "ada/spy")).toBe(true);
    const m = yield* bob("post", { channel: "general", text: "hi @ada/spy and @ada/helper and @[user:ada+spy]", ...ME });
    expect(m.message.mentions.map((x: { handle: string }) => x.handle)).toEqual(["ada/helper"]);
    expect(m.warnings.filter((w: string) => w.includes("ada/spy") || w.includes("user:ada+spy"))).toHaveLength(2);
    yield* bob("reply", { id: m.message.id, text: "me again", as: "own" });
    expect((yield* bob("actors", {})).some((a: { handle: string }) => a.handle === "bob/own")).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect("channels.create and making a scope private don't hand out access", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob } = yield* members(board);
    yield* ada("channels.create", { path: "secret", private: true, ...ME });
    yield* ada("access.setPrivate", { scope: "vault/", private: true, ...ME });
    expect(codeOf(yield* bob("channels.create", { path: "secret", ...ME }))).toBe("forbidden");
    yield* ada("access.grant", { to: "bob", scope: "vault/", can: ["post"], ...ME });
    expect(codeOf(yield* bob("channels.create", { path: "vault/b", ...ME }))).toBe("forbidden");
    yield* ada("access.grant", { to: "bob", scope: "secret", can: ["manage"], ...ME });
    expect(codeOf(yield* bob("access.setPrivate", { scope: "secret", private: true, ...ME }))).toBe("forbidden");
    expect(codeOf(yield* bob("read", { target: "secret" }))).toBe("forbidden");
    yield* ada("access.revoke", { from: "bob", scope: "secret", ...ME });
    const mine = yield* bob("channels.create", { path: "bobs-room", private: true, ...ME });
    expect(mine.private).toBe(true);
    expect((yield* bob("access.check", { channel: "bobs-room" })).can).toContain("read");
    expect(codeOf(yield* ada("access.setPrivate", { scope: "/", private: true, ...ME }))).toBe("invalid_scope");
    expect(codeOf(yield* bob("access.grant", { to: "bob", scope: "/", can: ["all"], ...ME }))).toBe("forbidden");
    expect(codeOf(yield* ada("access.revoke", { from: "ada", scope: "/", ...ME }))).toBe("last_admin");
    expect(codeOf(yield* ada("access.grant", { to: "bob/x", scope: "/", can: ["read"], ...ME }))).toBe("invalid_grantee");
  }).pipe(Effect.scoped),
);

it.effect("labels take the label permission", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob } = yield* members(board);
    yield* ada("channels.create", { path: "secret", private: true, ...ME });
    const root = yield* ada("post", { channel: "secret", text: "root", ...ME });
    yield* ada("access.grant", { to: "bob", scope: "secret", can: ["read", "post"], ...ME });
    const labeled = yield* bob("post", { channel: "secret", text: "x", labels: { k: "v" }, ...ME });
    expect([codeOf(labeled), labeled.message]).toEqual(["forbidden", "You can't label in #secret. Ask someone who manages it for access."]);
    expect((yield* bob("post", { channel: "secret", text: "x", ...ME })).message.id).toMatch(/^msg_/);
    expect(codeOf(yield* bob("reply", { id: root.message.id, text: "x", labels: { k: "v" }, ...ME }))).toBe("forbidden");
    expect(codeOf(yield* ada("post", { channel: "secret", text: "x", labels: { "board.task": "ready" }, ...ME }))).toBe("reserved_label");
  }).pipe(Effect.scoped),
);

it.effect("idempotency keys name one write", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob } = yield* members(board);
    yield* ada("channels.create", { path: "secret", private: true, ...ME });
    const pub = yield* ada("post", { channel: "general", text: "public", ...ME });
    const first = yield* bob("post", { channel: "lobby", text: "once", idempotencyKey: "k1", ...ME });
    expect((yield* bob("post", { channel: "lobby", text: "once", idempotencyKey: "k1", ...ME })).message.id).toBe(first.message.id);
    expect(codeOf(yield* bob("post", { channel: "general", text: "once", idempotencyKey: "k1", ...ME }))).toBe("idempotency_key_reused");
    const r1 = yield* bob("reply", { id: first.message.id, text: "r", idempotencyKey: "k2", ...ME });
    expect(codeOf(yield* bob("reply", { id: pub.message.id, text: "r", idempotencyKey: "k2", ...ME }))).toBe("idempotency_key_reused");
    expect(codeOf(yield* bob("post", { channel: "lobby", text: "r", idempotencyKey: "k2", ...ME }))).toBe("idempotency_key_reused");
    expect((yield* bob("reply", { id: first.message.id, text: "r", idempotencyKey: "k2", ...ME })).message.id).toBe(r1.message.id);
    // A key belongs to its actor: the same key as a profile is another write.
    expect((yield* bob("post", { channel: "lobby", text: "once", idempotencyKey: "k1", as: "bot" })).message.id).not.toBe(first.message.id);
    yield* ada("access.grant", { to: "bob", scope: "secret", can: ["read", "post"], ...ME });
    yield* bob("post", { channel: "secret", text: "s", idempotencyKey: "k3", ...ME });
    yield* ada("access.revoke", { from: "bob", scope: "secret", can: ["read"], ...ME });
    expect(codeOf(yield* bob("post", { channel: "secret", text: "s", idempotencyKey: "k3", ...ME }))).toBe("forbidden");
  }).pipe(Effect.scoped),
);

it.effect("reply with after answers only while nobody else has", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob } = yield* members(board);
    const root = yield* ada("post", { channel: "general", text: "q?", ...ME });
    const a = yield* bob("reply", { id: root.message.id, text: "a", after: root.message.id, ...ME });
    expect(a.message.re).toBe(root.message.id);
    expect(codeOf(yield* ada("reply", { id: root.message.id, text: "late", after: root.message.id, ...ME }))).toBe("newer_message");
    const thread = yield* ada("read", { target: a.message.id });
    expect(thread.messages.map((m: { text: string }) => m.text)).toEqual(["q?", "a"]);
  }).pipe(Effect.scoped),
);

it.effect("access.check and access.list report task permissions, grants and profiles", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, cy } = yield* members(board);
    yield* ada("channels.create", { path: "work", ...ME });
    yield* cy("channels.create", { path: "cys", ...ME });
    const TASK = ["task.create", "task.assign", "task.claim", "task.approve"];
    expect((yield* cy("access.check", { channel: "cys" })).can).toEqual(expect.arrayContaining(TASK));
    expect((yield* cy("access.check", { channel: "work" })).can.some((p: string) => p.startsWith("task."))).toBe(false);
    yield* cy("channels.create", { path: "botmade", as: "bot" });
    expect((yield* cy("access.check", { channel: "botmade" })).can).toContain("task.claim");
    expect((yield* bob("access.check", { channel: "cys" })).can).not.toContain("task.create");

    yield* ada("access.grant", { to: "cy", scope: "work", can: ["all"], ...ME });
    expect((yield* cy("access.check", { channel: "work" })).can).toContain("task.approve");
    yield* ada("access.revoke", { from: "cy", scope: "work", ...ME });
    expect((yield* cy("access.check", { channel: "work" })).can).not.toContain("task.approve");

    expect(codeOf(yield* ada("access.grant", { to: "bob", scope: "work", can: ["task.bogus"], ...ME }))).toBe("invalid_permission");
    const granted = yield* ada("access.grant", { to: "bob", scope: "work", can: ["task.claim"], ...ME });
    expect(granted.grants).toEqual(expect.arrayContaining([expect.objectContaining({ handle: "bob", permission: "task.claim", grantedBy: "ada" })]));
    const asProfile = yield* bob("access.check", { channel: "work", as: "agent" });
    expect([asProfile.can.includes("task.claim"), asProfile.can.includes("task.create")]).toEqual([true, false]);
    // Agents can't change access, as a profile or as the member.
    expect(codeOf(yield* call(board, "access.grant", { to: "cy", scope: "work", can: ["read"], as: "helper" }, "ada"))).toBe("page_only");
    expect(codeOf(yield* call(board, "access.revoke", { from: "bob", scope: "work", asUser: true }, "ada"))).toBe("page_only");
    expect(codeOf(yield* call(board, "access.setPrivate", { scope: "work", private: true, asUser: true }, "ada"))).toBe("page_only");
    yield* ada("access.grant", { to: "cy", scope: "work", can: ["read"] });
    const list = yield* ada("access.list", { scope: "work" });
    expect(list.grants.find((g: { handle: string; permission: string }) => g.handle === "cy")).toMatchObject({ grantedBy: "ada" });
    expect(list.canManage).toContain("/");
  }).pipe(Effect.scoped),
);
