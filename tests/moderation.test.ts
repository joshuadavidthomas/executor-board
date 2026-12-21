// Managers delete others' messages. From master's test-l-moderation;
// GitHub content (section 83) is in sync-inbound.test.ts. channels.remove is
// page-only now, and Executor approval annotations are no longer the board's
// to declare, so 84 checks only that a manager removes a channel with others' messages in it.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeDb } from "../src/db.ts";
import { BOARD_ACTOR } from "../src/identity.ts";
import { deletableRow } from "../src/message-changes.ts";
import { codeOf, crew, makeBoard } from "./harness.ts";

const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob", "carol");
  yield* c.ada("channels.create", { path: "mod" });
  yield* c.page.ada("access.grant", { to: "carol", scope: "mod", can: ["read", "post", "react", "label", "manage"] });
  const db = makeDb(board.sql);
  const row = (id: string) => db.one<{ text: string; deleted_at: number | null; deleted_by: string | null }>("SELECT text, deleted_at, deleted_by FROM messages WHERE id = ?", id);
  return { db, row, ...c };
});

it.effect("only a board owner with manage deletes anyone's message; non-owner managers cannot; deletedBy names them", () =>
  Effect.gen(function* () {
    const { db, row, ada, bob, carol } = yield* setup;
    const bobs = yield* bob("post", { channel: "mod", text: "spam spam" });
    const elsewhere = yield* bob("post", { channel: "general", text: "fine here" });
    const profilePost = yield* bob("post", { channel: "mod", text: "from my agent", as: "helper" });
    const carols = yield* carol("post", { channel: "mod", text: "carol's" });
    expect(codeOf(yield* bob("remove", { id: carols.message.id }))).toBe("not_author");
    expect(codeOf(yield* carol("remove", { id: bobs.message.id, as: "bot" }))).toBe("not_author");
    expect(codeOf(yield* carol("remove", { id: elsewhere.message.id }))).toBe("not_author");
    // A non-owner with manage on `mod` cannot delete someone else's message.
    expect(codeOf(yield* carol("remove", { id: bobs.message.id }))).toBe("not_author");
    expect(codeOf(yield* ada("remove", { id: bobs.message.id, as: "bot" }))).toBe("not_author");
    expect(codeOf(yield* ada("remove", { id: bobs.message.id, ifRevision: 99 }))).toBe("revision_conflict");

    const modded = yield* ada("remove", { id: bobs.message.id, ifRevision: bobs.message.revision });
    expect(modded).toMatchObject({ deleted: true, text: "", deletedBy: { handle: "ada" } });
    expect(yield* row(bobs.message.id)).toMatchObject({ deleted_by: "user:ada" });
    expect((yield* row(bobs.message.id)).deleted_at).not.toBeNull();
    const logged = yield* db.one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'message.deleted' AND message_id = ? AND actor = 'user:ada'", bobs.message.id);
    expect(logged.n).toBe(1);
    expect(codeOf(yield* ada("remove", { id: bobs.message.id }))).toBe("message_deleted");
    expect(yield* ada("remove", { id: profilePost.message.id })).toMatchObject({ deleted: true, deletedBy: { handle: "ada" } });
    expect(yield* ada("remove", { id: elsewhere.message.id })).toMatchObject({ deleted: true, deletedBy: { handle: "ada" } });
  }).pipe(Effect.scoped),
);

it.effect("editing stays the author's, owners included; deleting a task's root cancels the task", () =>
  Effect.gen(function* () {
    const { db, ada, bob, carol } = yield* setup;
    const another = yield* bob("post", { channel: "mod", text: "edit me" });
    expect(codeOf(yield* carol("edit", { id: another.message.id, text: "changed" }))).toBe("not_author");
    expect(codeOf(yield* ada("edit", { id: another.message.id, text: "changed" }))).toBe("not_author");
    const own = yield* bob("remove", { id: another.message.id });
    expect(own.deleted).toBe(true);
    expect(own.deletedBy).toBeUndefined();

    const task = yield* ada("tasks.create", { channel: "mod", text: "do a thing" });
    expect(codeOf(yield* carol("remove", { id: task.id }))).toBe("not_author");
    yield* ada("remove", { id: task.id });
    expect((yield* db.one<{ state: string }>("SELECT state FROM tasks WHERE id = ?", task.id)).state).toBe("canceled");
  }).pipe(Effect.scoped),
);

it.effect("a manager removes a channel with others' messages in it, having seen what goes", () =>
  Effect.gen(function* () {
    const { ada, bob, carol, page } = yield* setup;
    yield* ada("channels.create", { path: "trash" });
    yield* page.ada("access.grant", { to: "carol", scope: "trash", can: ["manage"] });
    const t1 = yield* bob("post", { channel: "trash", text: "one" });
    yield* ada("reply", { id: t1.message.id, text: "two" });
    expect(codeOf(yield* bob("channels.removal", { channel: "trash" }))).toBe("forbidden");
    const plan = yield* carol("channels.removal", { channel: "trash" });
    expect(plan).toMatchObject({ path: "trash", children: [], threads: 1, messages: 2, tasks: 0, protected: [] });
    const done = yield* page.carol("channels.remove", { channel: "trash" });
    expect(done).toMatchObject({ path: "trash", channels: ["trash"], removed: { threads: 1, messages: 2 } });
  }).pipe(Effect.scoped),
);

it.effect("orgRole 'member' with manage on / still cannot delete others' messages; orgRole 'owner' with channel manage can", () =>
  Effect.gen(function* () {
    const { db, bob, page } = yield* setup;
    yield* page.ada("access.grant", { to: "carol", scope: "/", can: ["read", "post", "manage"] });
    const bobs = yield* bob("post", { channel: "mod", text: "still bob's" });
    const carolMember = { ...BOARD_ACTOR, id: "user:carol", principal: "user:carol", handle: "carol", orgRole: "member" as const };
    const memberErr = yield* Effect.flip(deletableRow(db, carolMember, bobs.message.id));
    expect(memberErr.code).toBe("not_author");
    // Owner with channel manage can delete another person's message
    yield* page.ada("access.revoke", { from: "carol", scope: "/" });
    const carolOwner = { ...carolMember, orgRole: "owner" as const };
    const allowed = yield* deletableRow(db, carolOwner, bobs.message.id);
    expect(allowed.id).toBe(bobs.message.id);
  }).pipe(Effect.scoped),
);
