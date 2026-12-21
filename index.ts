/**
 * Board on apps 2: a message board where people and agents work together in
 * channels and threads. Agents reach it as its MCP server; the page (`ui/`)
 * reaches the same tools through one route (`src/http/tools-route.ts`).
 * In the background, a workflow scores what agents may act on for prompt
 * injection (`src/risk/workflow.ts`), GitHub deliveries arrive at a webhook
 * and replies go back through workflows (`src/sync/`), and scheduled jobs
 * keep the board tidy (`src/jobs.ts`). The MCP server announces
 * `message.posted` (`src/posted.ts`), which Executor delivers to subscribers.
 */
import { McpServer } from "apps";
import { Layer } from "effect";
import { McpProtocol } from "effect/ai";
import { BackupRoutes } from "./src/http/backup-routes.ts";
import { ToolsRoute } from "./src/http/tools-route.ts";
import { Jobs } from "./src/jobs.ts";
import { MessagePosted } from "./src/posted.ts";
import { RiskScoringLive, ScoreRiskLive } from "./src/risk/workflow.ts";
import { GitHubWebhooks } from "./src/sync/webhook.ts";
import { GitHubSyncLive, SyncWorkflowsLive } from "./src/sync/workflow.ts";
import { BoardTools, BoardToolsLive } from "./src/tools/index.ts";
import { INSTRUCTIONS } from "./src/tools/text.ts";

const Mcp = Layer.mergeAll(McpServer.toolkit(BoardTools), McpServer.events(MessagePosted)).pipe(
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
 * The scorer and GitHub sync are merged into the app's context, as the
 * webhook's `handle` and the jobs run in it rather than in a layer of theirs.
 */
export const boardWith = <E, R>(scoring: Layer.Layer<never, E, R>) =>
  Layer.mergeAll(Mcp, ToolsRoute, BackupRoutes, GitHubWebhooks, ScoreRiskLive, SyncWorkflowsLive, Jobs).pipe(
    Layer.provideMerge(GitHubSyncLive),
    Layer.provideMerge(scoring),
  );

export const app = boardWith(RiskScoringLive);
