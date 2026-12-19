import { appInterval, defineApp } from "apps";
import { requirements } from "./src/requirements.js";
import { sweepFiles } from "./src/files.js";
import { sweep } from "./src/tasks.js";
import { tools } from "./src/tools.js";

export default defineApp(requirements, {
  tools,
  schedules: {
    // Record lapsed claim leases every minute, so followers see task.expired.
    expireLeases: appInterval({ minutes: 1 }, sweep, {}),
    // Remove uploads nobody attached within a day.
    sweepFiles: appInterval({ minutes: 60 }, sweepFiles, {}),
  },
});
