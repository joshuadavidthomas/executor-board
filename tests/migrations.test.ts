// Executor Cloud runs a migration file as one script, through the Durable Object's SQLite `exec`,
// which refuses text after the last statement that holds no statement ("SQL code did not contain a
// statement"), such as a closing comment. apps/testing splits the file and drops comments, so only
// this check catches it before a deploy.
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { MIGRATIONS } from "./harness.ts";

it("ends every migration with a statement", () => {
  const files = readdirSync(MIGRATIONS).filter((file) => file.endsWith(".sql"));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const text = readFileSync(new URL(file, `${MIGRATIONS.href}/`), "utf8");
    expect({ file, tail: text.slice(text.lastIndexOf(";") + 1).trim() }).toEqual({ file, tail: "" });
  }
});
