// Files: uploads in parts, attaching, who may download, the upload sweep,
// and the small message gaps of master's test-d-gaps (28-30, 32). Bytes
// live in the app's file system; the sweep is given a recording stand-in for
// it, since tests can't reach the board's own.
import { expect, it } from "@effect/vitest";
import { Effect, type FileSystem } from "effect";
import { makeDb } from "../src/db.ts";
import { sweepUploads } from "../src/retention.ts";
import { codeOf, crew, makeBoard } from "./harness.ts";

const b64 = btoa("hello file");

const setup = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob", "cy");
  yield* c.ada("channels.create", { path: "general" });
  yield* c.page.ada("channels.create", { path: "secret", private: true });
  return { board, db: makeDb(board.sql), ...c };
});

it.effect("a file goes up in parts and comes down part by part", () =>
  Effect.gen(function* () {
    const { bob } = yield* setup;
    const first = yield* bob("files.upload", { name: "two/parts.txt", contentType: "text/plain", base64: btoa("hello "), done: false });
    expect(first).toMatchObject({ name: "two_parts.txt", parts: 1, complete: false });
    expect(codeOf(yield* bob("post", { channel: "general", text: "early", files: [first.id] }))).toBe("file_incomplete");
    const done = yield* bob("files.upload", { file: first.id, base64: btoa("world") });
    expect(done).toMatchObject({ id: first.id, parts: 2, size: 11, complete: true });
    expect(codeOf(yield* bob("files.upload", { base64: "not base64!" }))).toBe("invalid_base64");
    const posted = yield* bob("post", { channel: "general", text: "two parts", files: [first.id] });
    expect(posted.message.files).toMatchObject([{ id: first.id, name: "two_parts.txt", size: 11 }]);
    const parts = yield* Effect.forEach([0, 1], (part) => bob("files.download", { id: first.id, part }));
    expect(parts.map((p) => atob(p.base64)).join("")).toBe("hello world");
    expect(parts[0]).toMatchObject({ parts: 2, messageId: posted.message.id });
    expect(codeOf(yield* bob("post", { channel: "general", text: "again", files: [first.id] }))).toBe("file_attached");
  }).pipe(Effect.scoped),
);

it.effect("only the uploader attaches; readers of the message's channel download", () =>
  Effect.gen(function* () {
    const { ada, bob, cy } = yield* setup;
    const up = yield* ada("files.upload", { name: "plan.txt", base64: b64 });
    expect(codeOf(yield* bob("post", { channel: "general", text: "mine now", files: [up.id] }))).toBe("file_not_yours");
    expect(codeOf(yield* bob("files.download", { id: up.id }))).toBe("file_not_found");
    yield* ada("post", { channel: "secret", text: "private plan", files: [up.id] });
    expect(codeOf(yield* cy("files.download", { id: up.id }))).toBe("forbidden");
    expect((yield* ada("files.download", { id: up.id })).base64).toBe(b64);
  }).pipe(Effect.scoped),
);

it.effect("a files-only message; its files outlive its deletion for the uploader and readers of everything", () =>
  Effect.gen(function* () {
    const { board, db, ada, bob, cy, page } = yield* setup;
    const up = yield* bob("files.upload", { name: "a.txt", contentType: "text/plain", base64: b64 });
    const onlyFile = yield* bob("post", { channel: "general", text: "", files: [up.id] });
    expect(onlyFile.message).toMatchObject({ text: "", files: [{ id: up.id }] });
    expect(codeOf(yield* bob("post", { channel: "general", text: " " }))).toBe("empty_text");
    yield* bob("remove", { id: onlyFile.message.id });
    expect((yield* cy("read", { target: onlyFile.message.id })).messages[0].files).toEqual([]);
    expect((yield* bob("files.download", { id: up.id })).base64).toBe(b64);
    expect((yield* ada("files.download", { id: up.id })).base64).toBe(b64);
    yield* page.ada("access.setPrivate", { scope: "hidden/", private: true });
    expect(codeOf(yield* cy("files.download", { id: up.id }))).toBe("file_not_found");

    // A day on, the sweep takes unattached uploads, and keeps attached ones even when their message is gone.
    const stray = yield* bob("files.upload", { name: "stray.txt", base64: b64 });
    yield* db.run("UPDATE files SET created_at = created_at - ?", 2 * 24 * 60 * 60 * 1000);
    const removed: string[] = [];
    const fs = { remove: (path: string) => Effect.sync(() => void removed.push(path)) } as unknown as FileSystem.FileSystem;
    expect(yield* sweepUploads(db, fs)).toEqual({ removed: 1 });
    expect(removed).toEqual([expect.stringMatching(new RegExp(`^/files/${stray.id}/`))]);
    expect(codeOf(yield* bob("files.download", { id: stray.id }))).toBe("file_not_found");
    expect((yield* bob("files.download", { id: up.id })).base64).toBe(b64);
    void board;
  }).pipe(Effect.scoped),
);

it.effect("blocks and by round-trip; latestReply skips deleted replies", () =>
  Effect.gen(function* () {
    const { ada, bob } = yield* setup;
    const p = yield* bob("post", { channel: "general", text: "with data", blocks: [{ schema: "sandbox", version: 1, data: { id: "sb_1" } }], as: "w" });
    expect(p.message.blocks).toEqual([{ schema: "sandbox", version: 1, data: { id: "sb_1" } }]);
    expect(p.message.by).toMatchObject({ principal: "user:bob", profile: "w", handle: "bob/w" });
    expect(p.message.from).toBeUndefined();
    expect(codeOf(yield* bob("post", { channel: "general", text: "x", blocks: ["hi"] }))).toBe("invalid_blocks");

    const th = yield* ada("post", { channel: "general", text: "thread" });
    const keep = yield* bob("reply", { id: th.message.id, text: "kept" });
    const drop = yield* bob("reply", { id: th.message.id, text: "dropped" });
    yield* bob("remove", { id: drop.message.id });
    const sum = (yield* ada("read", { target: "general" })).threads.find((t: { root: { id: string } }) => t.root.id === th.message.id);
    expect(sum).toMatchObject({ latestReply: { id: keep.message.id }, replyCount: 1 });
  }).pipe(Effect.scoped),
);
