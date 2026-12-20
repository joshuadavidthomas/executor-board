import { defineApp } from "apps";
import { tools } from "./src/tools.js";

// Phase 4 ported the workflow (scoreRisk) and the schedules to src/risk/workflow.ts
// and src/jobs.ts; phase 5 ported the GitHub webhook, sync and its retry schedule
// to src/sync/. What's left here is message.posted (src/messages.ts), for phase 6.
export default defineApp({}, { tools });
