import { appInterval, defineApp } from "apps";
import { requirements } from "./src/requirements.js";
import { githubWebhook, retry } from "./src/sync.js";
import { tools } from "./src/tools.js";

// Phase 4 ported the workflow (scoreRisk) and the expireLeases, sweepFiles,
// riskSweep and prune schedules to src/risk/workflow.ts and src/jobs.ts.
export default defineApp(requirements, {
  tools,
  webhooks: { github: githubWebhook },
  schedules: {
    // Retry board replies that didn't reach GitHub.
    syncRetry: appInterval({ minutes: 1 }, retry, {}),
  },
});
