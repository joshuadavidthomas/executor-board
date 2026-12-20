import { appInterval, defineApp } from "apps";
import { requirements } from "./src/requirements.js";
import { sweepFiles } from "./src/files.js";
import { githubWebhook, retry } from "./src/sync.js";
import { prune, sweep } from "./src/tasks.js";
import { scoreRisk, sweep as sweepRisk } from "./src/risk-tools.js";
import { tools } from "./src/tools.js";

export default defineApp(requirements, {
  tools,
  webhooks: { github: githubWebhook },
  // Scores a message's revision for prompt-injection risk right after the write that queued it.
  workflows: { scoreRisk },
  schedules: {
    // Record lapsed claim leases every minute, so followers see task.expired.
    expireLeases: appInterval({ minutes: 1 }, sweep, {}),
    // Remove uploads nobody attached within a day.
    sweepFiles: appInterval({ minutes: 60 }, sweepFiles, {}),
    // Retry board replies that didn't reach GitHub.
    syncRetry: appInterval({ minutes: 1 }, retry, {}),
    // Score what the scoreRisk workflow left, and retry failed scores.
    riskSweep: appInterval({ minutes: 1 }, sweepRisk, {}),
    // Task changes and inbox changes are kept for 30 days.
    prune: appInterval({ minutes: 60 }, prune, {}),
  },
});
