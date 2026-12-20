import { can, canManageScope } from "../src/access.ts";
const ada = { principal: "executor:ada", privateScopes: ["secret", "ops/"], grants: [{ scope: "ops/db", permission: "read" }, { scope: "dev", permission: "manage" }] };
const r = {
  publicRead: can(ada, "dev", "read"),
  publicManage: can(ada, "dev", "manage"),
  otherManage: can(ada, "www", "manage"),
  secretRead: can(ada, "secret", "read"),
  opsRead: can(ada, "ops", "read"),
  opsSubRead: can(ada, "ops/web", "read"),
  opsDbRead: can(ada, "ops/db", "read"),
  opsDbPost: can(ada, "ops/db", "post"),
  secretishName: can(ada, "secrets", "read"),
  manageDevScope: canManageScope(ada, "dev"),
  manageDevSubtree: canManageScope(ada, "dev/"),
};
console.log(r);
