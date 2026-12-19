import { appInterval, defineApp } from "apps";
import { requirements } from "./src/requirements.js";
import { sweep } from "./src/tasks.js";
import { tools } from "./src/tools.js";

export default defineApp(requirements, {
  tools,
  schedules: {
    // Record lapsed claim leases every minute, so followers see task.expired.
    expireLeases: appInterval({ minutes: 1 }, sweep, {}),
  },
});
