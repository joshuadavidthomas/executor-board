import { defineApp } from "apps";
import { requirements } from "./src/requirements.js";
import { tools } from "./src/tools.js";

export default defineApp(requirements, { tools });
