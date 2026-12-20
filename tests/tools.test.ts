// The tools as an agent lists them: names, and which only read.
import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeBoard } from "./harness.ts";

it.effect("lists the phase 1 tools, marking the ones that only read", () =>
  Effect.gen(function* () {
    const board = yield* makeBoard();
    const tools = yield* board.listTools({ as: "ada" });
    const readOnly = tools.filter((t) => t.annotations["readOnlyHint"] === true).map((t) => t.name);
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "access.check",
        "access.grant",
        "access.list",
        "access.revoke",
        "access.setPrivate",
        "actors",
        "channels.create",
        "channels.list",
        "handle.set",
        "post",
        "read",
        "reply",
        "whoami",
      ].sort(),
    );
    expect(readOnly.sort()).toEqual(["access.check", "access.list", "actors", "channels.list", "read", "whoami"]);
    const post = tools.find((t) => t.name === "post")!;
    expect(Object.keys((post.inputSchema as { properties: object }).properties)).toEqual(
      expect.arrayContaining(["as", "asUser", "idempotencyKey"]),
    );
  }).pipe(Effect.scoped),
);
