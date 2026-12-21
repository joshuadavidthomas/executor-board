// Backups: the archive (backup/archive.ts) downloaded from one board and
// restored into an empty one comes back row for row, with its files; who may
// do either, and what a restore refuses; the nightly copy to R2 (backup/r2.ts)
// signed as S3 wants, recorded, and shown.
import { expect, it } from "@effect/vitest";
import * as Testing from "apps/testing";
import { CALL_HEADER } from "apps/contract";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { app } from "../index.ts";
import { INSTANCE_TABLES, TABLES } from "../src/backup/archive.ts";
import { authorization, sha256Hex } from "../src/backup/sigv4.ts";
import { makeDb } from "../src/db.ts";
import { agentOf, call, codeOf, crew, makeBoard, MIGRATIONS, type Board } from "./harness.ts";

const pageHeader = (kind: "request" | "tool") =>
  JSON.stringify({ invocation: "test", via: kind === "request" ? "request" : "call", reference: null, kind, name: "backup" });

/** GET /api/export as `as`, from the page unless `kind` says otherwise: the status and the bytes. */
const download = (board: Board, as: string, kind: "request" | "tool" = "request") =>
  Effect.gen(function* () {
    const response = yield* board.fetch("/api/export", { as, init: { method: "GET", headers: { [CALL_HEADER]: pageHeader(kind) } } });
    const bytes = new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));
    return { status: response.status, headers: response.headers, bytes };
  });

/** POST /api/import with `body` as `as`: the status and the JSON answer. */
const restore = (board: Board, as: string, body: BodyInit, type = "application/octet-stream", kind: "request" | "tool" = "request") =>
  Effect.gen(function* () {
    const response = yield* board.fetch("/api/import", {
      as,
      init: { method: "POST", headers: { [CALL_HEADER]: pageHeader(kind), "content-type": type }, body },
    });
    return { status: response.status, body: (yield* Effect.promise(() => response.json())) as any };
  });

const gunzip = (bytes: Uint8Array) =>
  Effect.promise(() => new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))).text()).pipe(
    Effect.map((text) => JSON.parse(text)),
  );

const gzipText = (text: string) =>
  Effect.promise(() => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()).pipe(Effect.map((b) => new Uint8Array(b)));

/** A board with something in every corner: private channels, threads, reactions, labels, tasks and a plan, approvals, policies, inboxes and a file. */
const seeded = Effect.gen(function* () {
  const board = yield* makeBoard();
  const c = yield* crew(board, "ada", "bob", "carol");
  const { ada, bob, page } = c;
  yield* ada("channels.create", { path: "dev" });
  yield* ada("channels.create", { path: "ops/db" });
  yield* page.ada("access.setPrivate", { scope: "ops/", private: true });
  yield* page.ada("access.grant", { to: "bob", scope: "ops/", can: ["read", "post"] });
  yield* page.ada("approvals.configure", { scope: "dev", require: "agent-created" });
  yield* page.ada("risk.configure", { scope: "ops/", threshold: 0.7 });
  const up = yield* ada("files.upload", { name: "notes.txt", contentType: "text/plain", base64: btoa("hello"), done: false });
  yield* ada("files.upload", { file: up.id, base64: btoa(" world") });
  const root = yield* ada("post", { channel: "dev", text: "see attached, @bob", labels: { state: "open" }, files: [up.id] });
  yield* bob("react", { id: root.message.id, emoji: "tada" });
  yield* bob("reply", { id: root.message.id, text: "thanks @ada" });
  yield* bob("post", { channel: "ops/db", text: "failover drill tonight" });
  yield* bob("inbox.follow", { channel: "dev" });
  const t1 = yield* ada("tasks.create", { channel: "dev", text: "first" });
  yield* ada("tasks.create", { channel: "dev", text: "second", needs: [t1.id] });
  yield* ada("tasks.createMany", { channel: "dev", idempotencyKey: "plan-1", tasks: [{ key: "a", text: "planned" }, { text: "after", needs: ["a"] }] });
  const claimed = yield* ada("tasks.claim", { id: t1.id });
  yield* ada("tasks.complete", { id: t1.id, claim: claimed.claim.claim, result: "done" });
  return { board, ...c, up, root };
});

it.effect("a downloaded archive restores into an empty board row for row, with its files, and the board carries on", () =>
  Effect.gen(function* () {
    const { board, up, root } = yield* seeded;
    const out = yield* download(board, "ada");
    expect(out.status).toBe(200);
    expect(out.headers.get("content-type")).toBe("application/gzip");
    expect(out.headers.get("content-disposition")).toMatch(/^attachment; filename="board-\d{4}-\d{2}-\d{2}\.json\.gz"$/);
    const archive = yield* gunzip(out.bytes);
    expect(archive).toMatchObject({ format: "board-archive", version: 1, schema: 10, exportedBy: "user:ada" });
    expect(archive.files).toHaveLength(2);

    const fresh = yield* makeBoard();
    const restored = yield* restore(fresh, "ada", out.bytes as BodyInit);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ exportedBy: "user:ada", files: 2 });
    expect(restored.body.rows.messages).toBe(archive.tables.messages.length);

    // Every table comes back as it was.
    const again = yield* gunzip((yield* download(fresh, "ada")).bytes);
    for (const table of TABLES) expect([table, again.tables[table]]).toEqual([table, archive.tables[table]]);
    expect(again.files).toEqual(archive.files);

    // Reads agree, files download, private channels stay private, and new writes follow on.
    const same = (name: string, args: unknown, who: string) =>
      Effect.gen(function* () {
        expect([name, who, yield* call(fresh, name, args, who)]).toEqual([name, who, yield* call(board, name, args, who)]);
      });
    yield* same("read", { target: root.message.id }, "bob");
    yield* same("read", { target: "ops/db" }, "bob");
    yield* same("inbox.list", {}, "bob");
    yield* same("tasks.list", {}, "ada");
    yield* same("overview", {}, "carol");
    expect(codeOf(yield* call(fresh, "read", { target: "ops/db" }, "carol"))).toBe("forbidden");
    const file = yield* agentOf(fresh, "ada")("files.download", { id: up.id, part: 1 });
    expect(atob(file.base64)).toBe(" world");
    const next = yield* agentOf(fresh, "ada")("post", { channel: "dev", text: "after the restore" });
    const maxSeq = Math.max(...archive.tables.events.map((e: { seq: number }) => e.seq));
    const events = makeDb(fresh.sql);
    const seq = (yield* events.one<{ seq: number }>("SELECT max(seq) AS seq FROM events WHERE message_id = ?", next.message.id)).seq;
    expect(seq).toBeGreaterThan(maxSeq);
  }).pipe(Effect.scoped),
);

it.effect("only a manager of the whole board, on the page, downloads or restores", () =>
  Effect.gen(function* () {
    const { board } = yield* seeded;
    expect((yield* download(board, "bob")).status).toBe(403);
    const agent = yield* download(board, "ada", "tool");
    expect(agent.status).toBe(403);
    expect(JSON.parse(new TextDecoder().decode(agent.bytes)).code).toBe("page_only");
    const bytes = (yield* download(board, "ada")).bytes;

    const fresh = yield* makeBoard();
    yield* crew(fresh, "ada", "bob");
    expect((yield* restore(fresh, "bob", bytes as BodyInit)).body.code).toBe("forbidden");
    expect((yield* restore(fresh, "ada", bytes as BodyInit, "application/octet-stream", "tool")).body.code).toBe("page_only");
    // A form on another site can't send these types without asking first.
    expect((yield* restore(fresh, "ada", bytes as BodyInit, "text/plain")).body.code).toBe("invalid_archive");
    expect((yield* restore(fresh, "ada", bytes as BodyInit, "multipart/form-data; boundary=x")).body.code).toBe("invalid_archive");
  }).pipe(Effect.scoped),
);

it.effect("a restore refuses a board with data, and an archive that isn't one or doesn't fit", () =>
  Effect.gen(function* () {
    const { board } = yield* seeded;
    const archive = yield* gunzip((yield* download(board, "ada")).bytes);
    expect((yield* restore(board, "ada", JSON.stringify(archive), "application/json")).body.code).toBe("board_not_empty");

    const fresh = yield* makeBoard();
    const tryJson = (value: unknown) => Effect.map(restore(fresh, "ada", JSON.stringify(value), "application/json"), (r) => r.body);
    expect((yield* restore(fresh, "ada", "not json", "application/json")).body.code).toBe("invalid_archive");
    expect((yield* tryJson({ format: "something-else" })).code).toBe("invalid_archive");
    expect((yield* tryJson({ ...archive, version: 2 })).message).toMatch(/version 1/);
    expect((yield* tryJson({ ...archive, schema: 99 })).message).toMatch(/newer board/);
    expect((yield* tryJson({ ...archive, tables: { ...archive.tables, apps_migrations: [] } })).message).toMatch(/apps_migrations/);
    expect((yield* tryJson({ ...archive, tables: { ...archive.tables, actors: [{ ...archive.tables.actors[0], admin: 1 }] } })).message).toMatch(/no column admin/);
    expect((yield* tryJson({ ...archive, files: [{ path: "/files/../../etc/passwd", base64: "" }] })).message).toMatch(/no attachment uses/);
    expect((yield* tryJson({ ...archive, tables: { ...archive.tables, labels: [{ message_id: { nested: 1 } }] } })).code).toBe("invalid_archive");
    const zippedJunk = new Uint8Array([0x1f, 0x8b, 1, 2, 3]);
    expect((yield* restore(fresh, "ada", zippedJunk as BodyInit, "application/gzip")).body.message).toMatch(/doesn't unzip/);
    // Nothing was written by any of those.
    const db = makeDb(fresh.sql);
    expect((yield* db.one<{ n: number }>("SELECT count(*) AS n FROM messages")).n).toBe(0);
    // Plain JSON restores too.
    expect((yield* restore(fresh, "ada", JSON.stringify(archive), "application/json")).status).toBe(200);
  }).pipe(Effect.scoped),
);

it.effect("whoever restores keeps managing the board; this app's webhook state starts over", () =>
  Effect.gen(function* () {
    const { board } = yield* seeded;
    const db = makeDb(board.sql);
    yield* db.run(
      `INSERT INTO sync_repos (provider, repo, pulls_channel, issues_channel, hook_id, hook_account, created_by, created_at)
       VALUES ('github', 'acme/web', 'dev', 'dev', 42, 'acct_old', 'user:ada', 1)`,
    );
    yield* db.run("INSERT INTO github_hooks (account_id, url, created_at) VALUES ('acct_old', 'https://old.example/hook', 1)");
    const archive = yield* gunzip((yield* download(board, "ada")).bytes);
    expect(Object.keys(archive.tables).sort()).toEqual([...TABLES].sort());

    // Dan isn't in the archive at all; restoring makes him an admin of what he restored.
    const fresh = yield* makeBoard();
    const freshDb = makeDb(fresh.sql);
    yield* freshDb.run("INSERT INTO github_hooks (account_id, url, created_at) VALUES ('acct_new', 'https://new.example/hook', 2)");
    expect((yield* restore(fresh, "dan", JSON.stringify(archive), "application/json")).status).toBe(200);
    expect(yield* freshDb.all("SELECT scope, permission FROM grants WHERE principal = 'user:dan'")).toEqual([{ scope: "/", permission: "all" }]);
    expect((yield* download(fresh, "dan")).status).toBe(200);
    expect(yield* freshDb.all("SELECT repo, hook_id, hook_account FROM sync_repos")).toEqual([{ repo: "acme/web", hook_id: null, hook_account: null }]);
    expect(yield* freshDb.all("SELECT account_id FROM github_hooks")).toEqual([{ account_id: "acct_new" }]);
  }).pipe(Effect.scoped),
);

it.effect("the archive holds every table the migrations make, but this app's own and Executor's", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const db = makeDb(board.sql);
    const tables = (yield* db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))
      .map((t) => t.name)
      .filter((name) => !/^(apps_|cluster_|sqlite_)/.test(name));
    expect(tables.sort()).toEqual([...TABLES, ...INSTANCE_TABLES].sort());
  }).pipe(Effect.scoped),
);

it.effect("SigV4 signs as AWS's published example does", () =>
  Effect.gen(function* () {
    // "GET Object" from AWS's Signature Version 4 examples for S3.
    const empty = yield* Effect.promise(() => sha256Hex(""));
    expect(empty).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const header = yield* Effect.promise(() =>
      authorization({
        method: "GET",
        path: "/test.txt",
        headers: { Host: "examplebucket.s3.amazonaws.com", Range: "bytes=0-9", "x-amz-content-sha256": empty, "x-amz-date": "20130524T000000Z" },
        payloadHash: empty,
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        region: "us-east-1",
        service: "s3",
        amzDate: "20130524T000000Z",
      }),
    );
    expect(header).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  }),
);

type Put = { method: string; url: string; headers: Record<string, string>; body: Uint8Array };

/** R2 faked as the app's HTTP client: records each request, and answers 200 or, `failing`, 403 AccessDenied. */
const fakeR2 = () => {
  const puts: Put[] = [];
  const state = { failing: false };
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      puts.push({ method: request.method, url: request.url, headers: { ...request.headers }, body });
      const response = state.failing
        ? new Response("<?xml version=\"1.0\"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", { status: 403 })
        : new Response(null, { status: 200, headers: { etag: '"abc"' } });
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  return { puts, state, http };
};

const R2_FIELDS = { accountId: "acct123", bucket: "board-backups", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "s3cr3t" };

const makeR2Board = (options: { linked?: boolean; now?: Date } = {}) =>
  Effect.gen(function* () {
    const r2 = fakeR2();
    const board = yield* Testing.make(app, {
      migrations: MIGRATIONS,
      print: "errors",
      http: r2.http,
      ...(options.now ? { now: options.now } : {}),
      tokens: options.linked === false ? {} : { "backups#r2": { token: R2_FIELDS.secretAccessKey, fields: R2_FIELDS } },
    });
    const c = yield* crew(board, "ada", "bob");
    yield* c.ada("channels.create", { path: "dev" });
    yield* c.ada("post", { channel: "dev", text: "worth keeping" });
    return { board, r2, ...c };
  });

it.effect("copying now puts a signed archive in the bucket and records it; status shows it", () =>
  Effect.gen(function* () {
    const { board, r2, page } = yield* makeR2Board();
    expect(yield* page.ada("backups.status")).toMatchObject({ manages: true, linked: true, bucket: "board-backups", schedule: "Every night at 03:00 UTC", canRestore: false });
    const run = yield* page.ada("backups.run");
    expect(run).toMatchObject({ trigger: "manual", error: null });
    expect(run.key).toMatch(/^board\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.json\.gz$/);
    const put = r2.puts.at(-1)!;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe(`https://acct123.r2.cloudflarestorage.com/board-backups/${run.key}`);
    expect(put.headers["x-amz-content-sha256"]).toBe(yield* Effect.promise(() => sha256Hex(put.body)));
    expect(put.headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(put.headers["authorization"]).not.toContain("s3cr3t");
    expect(run.bytes).toBe(put.body.byteLength);
    const archive = yield* gunzip(put.body);
    expect(archive).toMatchObject({ format: "board-archive", exportedBy: "board" });
    expect(archive.tables.messages.map((m: { text: string }) => m.text)).toEqual(["worth keeping"]);
    expect(yield* page.ada("backups.status")).toMatchObject({ last: { key: run.key }, landed: { key: run.key } });

    // Agents and members who don't manage the board get nothing.
    expect(codeOf(yield* call(board, "backups.run", {}, "ada"))).toBe("page_only");
    expect(codeOf(yield* call(board, "backups.status", {}, "ada"))).toBe("page_only");
    expect(codeOf(yield* page.bob("backups.run"))).toBe("forbidden");
    expect(yield* page.bob("backups.status")).toEqual({ manages: false, linked: false, schedule: "Every night at 03:00 UTC", canRestore: false });
  }).pipe(Effect.scoped),
);

it.effect("a copy R2 refuses is recorded with why, and the last landed copy stays shown", () =>
  Effect.gen(function* () {
    const { r2, page } = yield* makeR2Board();
    const good = yield* page.ada("backups.run");
    r2.state.failing = true;
    const bad = yield* page.ada("backups.run");
    expect(bad).toMatchObject({ key: null, bytes: null, error: "R2 answered 403 (AccessDenied)." });
    expect(yield* page.ada("backups.status")).toMatchObject({ last: { error: bad.error }, landed: { key: good.key } });
  }).pipe(Effect.scoped),
);

it.effect("with no bucket linked, copying now says so and the nightly job does nothing", () =>
  Effect.gen(function* () {
    const { board, r2, page } = yield* makeR2Board({ linked: false, now: new Date("2026-12-21T02:59:00Z") });
    expect(yield* page.ada("backups.status")).toMatchObject({ linked: false });
    expect(codeOf(yield* page.ada("backups.run"))).toBe("backup_not_linked");
    yield* board.advance("2 minutes");
    expect(r2.puts).toHaveLength(0);
    expect((yield* makeDb(board.sql).one<{ n: number }>("SELECT count(*) AS n FROM backup_runs")).n).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("the nightly job copies the board at 03:00 UTC", () =>
  Effect.gen(function* () {
    const { board, r2, page } = yield* makeR2Board({ now: new Date("2026-12-21T02:59:00Z") });
    yield* board.advance("1 minute");
    expect(r2.puts.map((p) => p.url)).toEqual(["https://acct123.r2.cloudflarestorage.com/board-backups/board/2026-12-21T03-00-00Z.json.gz"]);
    expect(yield* page.ada("backups.status")).toMatchObject({ last: { trigger: "nightly", key: "board/2026-12-21T03-00-00Z.json.gz", error: null } });
  }).pipe(Effect.scoped),
);

it.effect("an empty board says it can be restored into", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const { page } = yield* crew(board, "ada");
    expect(yield* page.ada("backups.status")).toMatchObject({ linked: false, canRestore: true });
  }).pipe(Effect.scoped),
);

it.effect("uploads nobody attached don't keep a board from being restored into, and the restore removes them", () =>
  Effect.gen(function* () {
    const { board } = yield* seeded;
    const bytes = (yield* download(board, "ada")).bytes;
    const fresh = yield* makeBoard();
    const { page } = yield* crew(fresh, "ada");
    const stray = yield* agentOf(fresh, "ada")("files.upload", { name: "stray.bin", base64: btoa("left over") });
    const db = makeDb(fresh.sql);
    expect(yield* page.ada("backups.status")).toMatchObject({ canRestore: true });
    expect((yield* restore(fresh, "ada", bytes as BodyInit)).status).toBe(200);
    expect(yield* db.all("SELECT id FROM files WHERE id = ?", stray.id)).toEqual([]);
    expect(codeOf(yield* agentOf(fresh, "ada")("files.download", { id: stray.id }))).toBe("file_not_found");
  }).pipe(Effect.scoped),
);
