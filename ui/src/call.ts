/**
 * The page's one way to the board: `POST /api/tools/<name>` with the tool's
 * input, typed from the tools themselves (types only; nothing of the server
 * is bundled). A refusal throws a BoardCallError with the board's code.
 */
import type { Tool, Toolkit } from "effect/ai";
import type { BoardTools } from "../../src/tools/index.ts";
import { BoardCallError } from "./errors.ts";

type Tools = Toolkit.Tools<typeof BoardTools>;
export type ToolName = keyof Tools & string;
export type Input<N extends ToolName> = Tool.ParametersEncoded<Tools[N]>;
export type Output<N extends ToolName> = Tool.SuccessEncoded<Tools[N]>;

const isRefusal = (body: unknown): body is { code: string; message: string } =>
  typeof body === "object" && body !== null && (body as { _tag?: unknown })._tag === "BoardError";

/** Call a board tool as the signed-in member. */
export async function call<N extends ToolName>(name: N, input: Input<N>): Promise<Output<N>> {
  const response = await fetch(`/api/tools/${name}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(input),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok && body !== undefined) return body as Output<N>;
  if (isRefusal(body)) throw new BoardCallError(body.code, body.message, response.status);
  throw new BoardCallError(undefined, "", response.status);
}

/**
 * Restore an archive into the board (`POST /api/import`), sending the file as
 * it is. `application/octet-stream` is a type no other site's form can send,
 * so the board knows the request is the page's. A refusal throws a
 * BoardCallError, as `call` does.
 */
export async function restoreArchive(file: Blob): Promise<RestoreResult> {
  const response = await fetch("/api/import", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream", accept: "application/json" },
    body: file,
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok && body !== undefined) return body as RestoreResult;
  if (isRefusal(body)) throw new BoardCallError(body.code, body.message, response.status);
  throw new BoardCallError(undefined, "", response.status);
}

/** What a restore put back: rows per table and the attachments' parts. */
export type RestoreResult = { exportedAt: string; exportedBy: string; rows: Record<string, number>; files: number };
