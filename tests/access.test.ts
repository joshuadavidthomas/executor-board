// Access: grants, private scopes and permission checks, and what a private
// channel keeps from members without `read`. Ported from master's
// access-test, test-a-leaks (sections 3, 4, 6, 7, 11) and test-f-security
// (sections 2 to 4); the task, inbox, events, wait and sync checks there come
// with their phases.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { can, canManageScope, holdsOnScope, isBoardOwner, loadAccess } from "../src/access.ts";
import { makeDb } from "../src/db.ts";
import { BOARD_ACTOR } from "../src/identity.ts";
import { call, callAsPage, codeOf, makeBoard, routeCall, type Board } from "./harness.ts";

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
      PAGE_ONLY.has(name) || (name === "channels.create" && args.private === true)
        ? callAsPage(board, name, withoutWriter(args), who)
        : call(board, name, args, who);
    return { ada: as("ada"), bob: as("bob"), cy: as("cy") };
  });

it("can and canManageScope follow scopes, subtrees and private scopes", () => {
  const ada = {
    principal: "user:ada",
    privateScopes: ["secret", "ops/"],
    grants: [
      { scope: "ops/db", permission: "read" },
      { scope: "dev", permission: "read" },
      { scope: "dev", permission: "manage" },
    ],
  };
  expect(can(ada, "dev", "read")).toBe(true);
  expect(can(ada, "dev", "manage")).toBe(true);
  expect(can(ada, "dev", "post")).toBe(false);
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

it.effect("organization owners can always manage grants, while closed channels apply to owners too", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const db = makeDb(board.sql);
    const actor = { ...BOARD_ACTOR, id: "user:x", principal: "user:x" };
    yield* board.sql`INSERT INTO grants (principal, scope, permission, granted_by, created_at) VALUES ('everyone', 'secret', 'none', 'user:y', 0)`;
    for (const [role, manages] of [["owner", true], ["admin", true], ["member", false], [null, false]] as const) {
      const access = yield* loadAccess(db, { ...actor, orgRole: role });
      // Owners/admins can always manage grants (even on closed scopes), and read open channels,
      // while a channel closed to `everyone` stays closed to owners until they grant themselves access.
      expect([role, canManageScope(access, "/"), canManageScope(access, "secret"), can(access, "open", "read"), can(access, "secret", "read")]).toEqual([
        role,
        manages,
        manages,
        true,
        false,
      ]);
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
    // Closing a channel (via channels.create private:true or access.setPrivate private:true) requires owner/board admin.
    expect(codeOf(yield* bob("channels.create", { path: "bobs-room", private: true, ...ME }))).toBe("forbidden");
    const mine = yield* ada("channels.create", { path: "adas-room", private: true, ...ME });
    expect(mine.private).toBe(true);
    expect((yield* ada("access.check", { channel: "adas-room" })).can).toContain("read");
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
    const secPost = yield* bob("post", { channel: "secret", text: "s", idempotencyKey: "k3", ...ME });
    const secReply = yield* bob("reply", { id: secPost.message.id, text: "sr", idempotencyKey: "k4", ...ME });
    yield* ada("access.revoke", { from: "bob", scope: "secret", can: ["read"], ...ME });
    // With `post` alone, Bob can still retry his own post idempotency key, edit it, and start new threads.
    expect((yield* bob("post", { channel: "secret", text: "s", idempotencyKey: "k3", ...ME })).message.id).toBe(secPost.message.id);
    expect((yield* bob("edit", { id: secPost.message.id, text: "s edited", ...ME })).message.text).toBe("s edited");
    expect((yield* bob("post", { channel: "secret", text: "new thread", ...ME })).message.id).toMatch(/^msg_/);
    // Replying (and retrying a reply) requires both `read` and `post`.
    expect(codeOf(yield* bob("reply", { id: secPost.message.id, text: "no read", ...ME }))).toBe("forbidden");
    expect(codeOf(yield* bob("reply", { id: secPost.message.id, text: "no read", after: secReply.message.id, ...ME }))).toBe("forbidden");
    expect(codeOf(yield* bob("reply", { id: secPost.message.id, text: "sr", idempotencyKey: "k4", ...ME }))).toBe("forbidden");
    // Once `post` is revoked too, retrying the post key fails.
    yield* ada("access.revoke", { from: "bob", scope: "secret", can: ["post"], ...ME });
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

it("manage implies sync, holdsOnScope checks whole-scope coverage, and isBoardOwner respects orgRole", () => {
  const manager = {
    principal: "user:bob",
    privateScopes: ["dev/secret"],
    grants: [
      { scope: "dev/", permission: "read" },
      { scope: "dev/", permission: "post" },
      { scope: "dev/", permission: "manage" },
      { scope: "dev/one", permission: "read" },
      { scope: "solo", permission: "manage" },
    ],
    orgRole: "member",
  };
  // manage implies sync
  expect(can(manager, "dev/a", "sync")).toBe(true);
  expect(can(manager, "solo", "sync")).toBe(true);
  expect(can(manager, "other", "sync")).toBe(false);
  // holdsOnScope: dev/secret (`everyone = none`) and dev/one (`read` only) narrow `dev/`
  expect(holdsOnScope(manager, "dev/", "sync")).toBe(false);
  expect(holdsOnScope(manager, "dev/a", "sync")).toBe(true);
  expect(holdsOnScope(manager, "dev/", "post")).toBe(false);
  expect(holdsOnScope(manager, "dev/open", "post")).toBe(true);
  expect(holdsOnScope(manager, "dev/", "read")).toBe(false);
  expect(holdsOnScope(manager, "dev/open", "read")).toBe(true);
  expect(holdsOnScope(manager, "dev/secret", "read")).toBe(false);
  expect(holdsOnScope(manager, "dev/", "task.create")).toBe(false);
  expect(holdsOnScope(manager, "solo", "sync")).toBe(true);
  // With read on dev/secret too, read holds across all of dev/
  const withSecretRead = { ...manager, grants: [...manager.grants, { scope: "dev/secret", permission: "read" }] };
  expect(holdsOnScope(withSecretRead, "dev/", "read")).toBe(true);
  // Exact scope read does not cover a private subtree (only open channels under an exact private scope default to readable)
  const privSub = {
    principal: "user:bob",
    privateScopes: ["dev/one/"],
    grants: [{ scope: "dev/one", permission: "read" }],
  };
  expect(holdsOnScope(privSub, "dev/one/", "read")).toBe(false);
  expect(holdsOnScope(privSub, "dev/one", "read")).toBe(true);
  // Narrow scope inside a private subtree is covered by an exact grant there
  const nestedPriv = {
    principal: "user:bob",
    privateScopes: ["vault/"],
    grants: [{ scope: "vault/a", permission: "read" }],
  };
  expect(holdsOnScope(nestedPriv, "vault/a", "read")).toBe(true);
  expect(holdsOnScope(nestedPriv, "vault/", "read")).toBe(false);
  // isBoardOwner
  expect(isBoardOwner({ principal: "user:a", privateScopes: [], grants: [], orgRole: "owner" })).toBe(true);
  expect(isBoardOwner({ principal: "user:a", privateScopes: [], grants: [], orgRole: "admin" })).toBe(true);
  expect(isBoardOwner({ principal: "user:a", privateScopes: [], grants: [{ scope: "/", permission: "all" }], orgRole: "member" })).toBe(false);
  expect(isBoardOwner({ principal: "user:a", privateScopes: [], grants: [{ scope: "/", permission: "all" }], orgRole: null })).toBe(true);
  expect(isBoardOwner({ principal: "user:a", privateScopes: [], grants: [{ scope: "mod", permission: "manage" }], orgRole: null })).toBe(false);
});

it.effect("cannot grant more than you have (including all and private subtrees), and manage implies sync", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, cy } = yield* members(board);
    yield* ada("channels.create", { path: "dev/open", ...ME });
    yield* ada("channels.create", { path: "dev/secret", private: true, ...ME });
    yield* ada("access.grant", { to: "bob", scope: "dev/", can: ["read", "post", "react", "label", "manage"], ...ME });
    // manage implies sync in access.check
    expect((yield* bob("access.check", { channel: "dev/open" })).can).toContain("sync");
    // bob can grant sync and post on dev/open (where he holds manage+post)
    expect(codeOf(yield* bob("access.grant", { to: "cy", scope: "dev/open", can: ["sync"], ...ME }))).toBeUndefined();
    expect(codeOf(yield* bob("access.grant", { to: "cy", scope: "dev/open", can: ["post"], ...ME }))).toBeUndefined();
    // bob cannot grant read on dev/ (because dev/secret is closed to everyone and bob lacks read there)
    expect(codeOf(yield* bob("access.grant", { to: "cy", scope: "dev/", can: ["read"], ...ME }))).toBe("forbidden");
    // bob cannot grant task.claim or all on dev/open
    expect(codeOf(yield* bob("access.grant", { to: "cy", scope: "dev/open", can: ["task.claim"], ...ME }))).toBe("forbidden");
    expect(codeOf(yield* bob("access.grant", { to: "cy", scope: "dev/open", can: ["all"], ...ME }))).toBe("forbidden");
    // Once bob creates a channel and holds read/post/react/label/manage there, he holds every permission including task.* and can grant all
    yield* bob("channels.create", { path: "bobs-ch", ...ME });
    yield* ada("access.grant", { to: "bob", scope: "bobs-ch", can: ["read", "post", "react", "label", "manage"], ...ME });
    expect(codeOf(yield* bob("access.grant", { to: "cy", scope: "bobs-ch", can: ["all"], ...ME }))).toBeUndefined();
  }).pipe(Effect.scoped),
);

it.effect("channels.create private:true is page-only, owner-only, and returns 409 channel_exists / channel_granted", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, cy } = yield* members(board);
    // Agent path refused
    expect(codeOf(yield* call(board, "channels.create", { path: "agent-priv", private: true, asUser: true }, "ada"))).toBe("page_only");
    // Existing channel or child -> 409 channel_exists
    yield* ada("channels.create", { path: "parent/child", ...ME });
    expect(yield* routeCall(board, "channels.create", { path: "parent/child", private: true }, "ada")).toMatchObject({
      status: 409,
      body: { code: "channel_exists" },
    });
    expect(yield* routeCall(board, "channels.create", { path: "parent", private: true }, "ada")).toMatchObject({
      status: 409,
      body: { code: "channel_exists" },
    });
    // Underscore escaping: existing `a_b/sub` does not block `axb`
    yield* ada("channels.create", { path: "a_b/sub", ...ME });
    expect(yield* routeCall(board, "channels.create", { path: "axb", private: true }, "ada")).toMatchObject({
      status: 200,
      body: { path: "axb", private: true },
    });
    // Existing grant reaching path -> 409 channel_granted
    yield* ada("access.grant", { to: "bob", scope: "sec/", can: ["read"], ...ME });
    expect(yield* routeCall(board, "channels.create", { path: "sec/ops", private: true }, "ada")).toMatchObject({
      status: 409,
      body: { code: "channel_granted" },
    });
    // Non-admin `/` grant also blocks with channel_granted
    yield* ada("access.grant", { to: "cy", scope: "/", can: ["read"], ...ME });
    expect(yield* routeCall(board, "channels.create", { path: "brand-new", private: true }, "ada")).toMatchObject({
      status: 409,
      body: { code: "channel_granted" },
    });
    // Revoke cy's `/` read; another admin's `/` all does NOT block
    yield* ada("access.revoke", { from: "cy", scope: "/", ...ME });
    yield* ada("access.grant", { to: "cy", scope: "/", can: ["all"], ...ME });
    expect(yield* routeCall(board, "channels.create", { path: "brand-new", private: true }, "ada")).toMatchObject({
      status: 200,
      body: { path: "brand-new", private: true },
    });
    // Channel-level manager cannot close a channel, but can reopen it
    yield* ada("channels.create", { path: "team", ...ME });
    yield* ada("access.grant", { to: "bob", scope: "team", can: ["manage"], ...ME });
    expect(codeOf(yield* bob("access.setPrivate", { scope: "team", private: true, ...ME }))).toBe("forbidden");
    yield* ada("access.setPrivate", { scope: "team", private: true, ...ME });
    expect(codeOf(yield* bob("access.setPrivate", { scope: "team", private: false, ...ME }))).toBeUndefined();
    expect((yield* bob("access.check", { channel: "team" })).private).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("access.list and access.check with `for` require manage on /", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, cy } = yield* members(board);
    yield* ada("channels.create", { path: "dev", ...ME });
    yield* ada("access.grant", { to: "bob", scope: "dev", can: ["manage"], ...ME });
    // Channel-only manager cannot list board grants or check someone else's access
    expect(codeOf(yield* bob("access.list", {}))).toBe("forbidden");
    expect(codeOf(yield* bob("access.list", { scope: "dev" }))).toBe("forbidden");
    expect(codeOf(yield* bob("access.check", { channel: "dev", for: "cy" }))).toBe("forbidden");
    // Channel-only manager can still check their own access and see canManageBoard: false in overview
    expect((yield* bob("access.check", { channel: "dev" })).can).toContain("manage");
    expect((yield* bob("overview", {})).canManageBoard).toBe(false);
    expect((yield* ada("overview", {})).canManageBoard).toBe(true);
    // Board admin can list grants and explain someone else's access
    expect((yield* ada("access.list", {})).canManage).toContain("/");
    const explained = yield* ada("access.check", { channel: "dev", for: "bob" });
    expect(explained.can).toEqual(expect.arrayContaining(["manage", "sync"]));
    expect(codeOf(yield* ada("access.check", { channel: "dev", for: "bob/bot" }))).toBe("invalid_grantee");
    expect(codeOf(yield* ada("access.check", { channel: "dev", for: "nobody" }))).toBe("actor_not_found");
  }).pipe(Effect.scoped),
);

it.effect("specificity precedence: exact > longest subtree > /, individual > all-users > everyone, none denials, read-only channels, and explain", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { ada, bob, cy } = yield* members(board);
    yield* ada("channels.create", { path: "announcements", ...ME });
    yield* ada("channels.create", { path: "dev/api", ...ME });
    yield* ada("channels.create", { path: "dev/secret", ...ME });

    // 1. Read-only open channel via `everyone = read`: exact channel beats `all-users` at `/`
    yield* ada("access.grant", { to: "everyone", scope: "announcements", can: ["read"], ...ME });
    expect((yield* bob("access.check", { channel: "announcements" }))).toMatchObject({
      private: false,
      can: ["read"],
      decidedBy: { scope: "announcements", principal: "everyone", permissions: ["read"] },
    });
    expect(codeOf(yield* bob("post", { channel: "announcements", text: "nope", ...ME }))).toBe("forbidden");
    // Even owner ada is narrowed by `everyone = read` until she grants herself access at `announcements`
    expect(codeOf(yield* ada("post", { channel: "announcements", text: "also narrowed", ...ME }))).toBe("forbidden");
    yield* ada("access.grant", { to: "ada", scope: "announcements", can: ["all"], ...ME });
    expect((yield* ada("post", { channel: "announcements", text: "allowed now", ...ME })).message.id).toMatch(/^msg_/);

    // 2. Narrow a wider grant on a child channel, and deny a specific person with `none`
    yield* ada("access.grant", { to: "bob", scope: "dev/", can: ["all"], ...ME });
    yield* ada("access.grant", { to: "bob", scope: "dev/secret", can: ["none"], ...ME });
    yield* ada("access.grant", { to: "bob", scope: "dev/api", can: ["read"], ...ME });
    expect((yield* bob("access.check", { channel: "dev/secret" }))).toMatchObject({
      can: [],
      decidedBy: { scope: "dev/secret", principal: "user:bob", permissions: ["none"] },
    });
    expect(codeOf(yield* bob("read", { target: "dev/secret" }))).toBe("forbidden");
    // dev/api narrowed from `all` to `read` (no post, no task perms)
    expect((yield* bob("access.check", { channel: "dev/api" })).can).toEqual(["read"]);
    expect(codeOf(yield* bob("post", { channel: "dev/api", text: "blocked", ...ME }))).toBe("forbidden");
    // cy can still read/post dev/secret (open channel; only bob was denied)
    expect((yield* cy("post", { channel: "dev/secret", text: "cy is fine", ...ME })).message.id).toMatch(/^msg_/);

    // 3. `none` cannot be combined with other permissions, and non-owners cannot grant to `everyone`/`all-users`
    expect(codeOf(yield* ada("access.grant", { to: "bob", scope: "dev", can: ["none", "read"], ...ME }))).toBe("invalid_permission");
    expect(codeOf(yield* bob("access.grant", { to: "everyone", scope: "dev", can: ["none"], ...ME }))).toBe("forbidden");

    // 4. `everyone` never lets anyone in by itself when `all-users` at `/` is set to `none`
    yield* ada("access.grant", { to: "all-users", scope: "/", can: ["none"], ...ME });
    expect((yield* cy("access.check", { channel: "announcements" })).can).toEqual([]);
    expect(codeOf(yield* cy("read", { target: "announcements" }))).toBe("forbidden");
    // Restoring `all-users` at `/` re-enables default access
    yield* ada("access.revoke", { from: "all-users", scope: "/", ...ME });
    expect((yield* cy("access.check", { channel: "announcements" })).can).toEqual(["read"]);
  }).pipe(Effect.scoped),
);
