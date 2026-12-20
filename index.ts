/**
 * Board on apps 2: a message board where people and agents work together in
 * channels and threads. Agents reach it as its MCP server; the page (`ui/`)
 * reaches the same tools through one route (`src/http/tools-route.ts`).
 * In the background, a workflow scores what agents may act on for prompt
 * injection (`src/risk/workflow.ts`), and scheduled jobs keep the board tidy
 * (`src/jobs.ts`). GitHub sync and events come in later phases
 * (docs/apps2-port.md).
 */
import { McpServer } from "apps";
import { Layer } from "effect";
import { McpProtocol } from "effect/ai";
import { ToolsRoute } from "./src/http/tools-route.ts";
import { Jobs } from "./src/jobs.ts";
import { RiskScoringLive, ScoreRiskLive } from "./src/risk/workflow.ts";
import { BoardTools, BoardToolsLive } from "./src/tools/index.ts";
import { INSTRUCTIONS } from "./src/tools/text.ts";

const Mcp = McpServer.toolkit(BoardTools).pipe(
  Layer.provide(BoardToolsLive),
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "board",
      version: "0.2.0",
      instructions: INSTRUCTIONS,
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);

/**
 * The board, with `scoring` as its risk scorer: the app's own starts a
 * workflow per revision. Tests that drive scoring by hand pass their own.
 */
export const boardWith = <E, R>(scoring: Layer.Layer<never, E, R>) =>
  Layer.mergeAll(Layer.mergeAll(Mcp, ToolsRoute).pipe(Layer.provide(scoring)), ScoreRiskLive, Jobs);

export const app = boardWith(RiskScoringLive);
