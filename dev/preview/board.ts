// Dev-only. The board's real tool handlers over an in-memory node:sqlite
// database, as tests/harness.mts runs them, with an actor per request.
import { Effect } from "effect";
import { fakeClassifier, githubDeliveries, makeBoard } from "../../tests/harness.mts";
import { tools } from "../../src/tools.ts";
import { seed } from "./seed.ts";

type Node = { kind: string; run?: (ctx: unknown, input: unknown) => unknown; children?: Record<string, Node> };

/** Every operation by its tool name, such as `tasks.approve`, walked from the app's router. */
function operations(): Map<string, Node> {
  const root = (tools as unknown as Record<symbol, Node>)[Object.getOwnPropertySymbols(tools)[0]!]!;
  const out = new Map<string, Node>();
  const walk = (node: Node, prefix: string) => {
    if (node.children) for (const [k, v] of Object.entries(node.children)) walk(v, prefix ? `${prefix}.${k}` : k);
    else out.set(prefix, node);
  };
  walk(root, "");
  return out;
}

export type World = Awaited<ReturnType<typeof makeWorld>>;

export async function makeWorld(seeded: boolean) {
  const board = makeBoard();
  const base = board.ctxFor("josh", "josh");
  const clef = fakeClassifier(base);
  const ctx = (handle: string) => clef.linked(board.ctxFor(handle, handle));
  const ops = operations();

  async function call(handle: string, name: string, input: unknown) {
    const op = ops.get(name);
    if (!op?.run) throw new Error(`unknown_operation: No tool named ${name}.`);
    const exit = await Effect.runPromiseExit(op.run(ctx(handle), input) as Effect.Effect<unknown, Error>);
    // Score whatever the write queued, as the scoreRisk workflow would.
    await clef.drain();
    if (exit._tag === "Success") return exit.value;
    const cause = exit.cause as { failures?: Error[]; reasons?: { error?: Error; defect?: Error }[] };
    const error = cause.failures?.[0] ?? cause.reasons?.[0]?.error ?? cause.reasons?.[0]?.defect;
    throw error instanceof Error ? error : new Error(String(error));
  }

  const world = { call, deliver: githubDeliveries(board.sql, "acme/web"), sql: board.sql };
  if (seeded) await seed(world);
  return world;
}
