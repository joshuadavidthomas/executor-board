// The tools as an agent lists them: names, which only read, and which take no writer.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeBoard } from "./harness.ts";

const TOOLS = [
  "access.check", "access.grant", "access.list", "access.revoke", "access.setPrivate",
  "actors", "approvals.configure", "approvals.status", "backups.run", "backups.status",
  "channels.create", "channels.list", "channels.removal", "channels.remove",
  "edit", "events", "files.download", "files.upload", "handle.set",
  "inbox.add", "inbox.follow", "inbox.follows", "inbox.list", "inbox.mark", "inbox.remove",
  "inbox.snooze", "inbox.unfollow", "inbox.unsnooze", "inbox.wait",
  "label", "overview", "post", "react", "read", "remove", "reply", "risk.configure", "risk.rescore", "risk.status",
  "schedules.cancel", "schedules.create", "schedules.list",
  "sync.link", "sync.list", "sync.unlink", "sync.where",
  "tasks.approve", "tasks.assign", "tasks.block", "tasks.cancel", "tasks.claim", "tasks.complete",
  "tasks.create", "tasks.createMany", "tasks.fail", "tasks.list", "tasks.needs", "tasks.promote",
  "tasks.release", "tasks.renew", "tasks.reopen", "tasks.revokeApproval", "tasks.unblock",
  "wait", "whoami",
];

const READ_ONLY = [
  "access.check", "access.list", "actors", "approvals.status", "backups.status", "channels.list", "channels.removal", "events", "files.download",
  "inbox.follows", "inbox.list", "inbox.wait", "overview", "read", "risk.status", "schedules.list", "sync.list", "sync.where", "tasks.list", "wait", "whoami",
];

/** Page-only: a person on the board's page does these as themselves, so they take no `as` or `asUser`. */
const PAGE_ONLY = [
  "access.grant", "access.revoke", "access.setPrivate", "approvals.configure", "backups.run", "backups.status", "channels.remove",
  "risk.configure", "sync.link", "sync.unlink", "tasks.approve", "tasks.revokeApproval",
];

it.effect("lists the tools, marking the ones that only read", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const tools = yield* board.listTools({ as: "ada" });
    const readOnly = tools.filter((t) => t.annotations["readOnlyHint"] === true).map((t) => t.name);
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    expect(readOnly.sort()).toEqual([...READ_ONLY].sort());
    const fields = (name: string) => Object.keys((tools.find((t) => t.name === name)!.inputSchema as { properties?: object }).properties ?? {});
    expect(fields("post")).toEqual(expect.arrayContaining(["as", "asUser", "idempotencyKey"]));
    for (const name of PAGE_ONLY) expect([name, fields(name).filter((f) => f === "as" || f === "asUser")]).toEqual([name, []]);
  }).pipe(Effect.scoped),
);
