/**
 * Board on apps 2: a message board where people and agents work together in
 * channels and threads. Agents reach it as its MCP server; the page (`ui/`)
 * reaches the same tools through one route (`src/http/tools-route.ts`).
 * Background work, GitHub sync and events come in later phases
 * (docs/apps2-port.md).
 */
import { McpServer } from "apps";
import { Layer } from "effect";
import { McpProtocol } from "effect/ai";
import { ToolsRoute } from "./src/http/tools-route.ts";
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

export const app = Layer.mergeAll(Mcp, ToolsRoute);
