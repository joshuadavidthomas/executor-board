// F. Task permissions: posting doesn't make or take work. ada (admin) makes
// "work"; bob, cy and dan are plain members until granted.
import { check, isErr, makeBoard, run, summary } from "./harness.mts";
import * as A from "../src/access-tools.ts";
import * as T from "../src/tasks.ts";
import * as Tools from "../src/tools.ts";

const { ctxFor } = makeBoard();
const ada = ctxFor("ada", "ada"), bob = ctxFor("bob", "bob"), cy = ctxFor("cy", "cy"), dan = ctxFor("dan", "dan");
await run(Tools.createChannel, ada, { path: "work" }); // ada writes first: admin
for (const ctx of [bob, cy, dan]) await run(Tools.whoami, ctx, {});
const adaTask = await run(T.create, ada, { channel: "work", text: "ada's task" });
const ready = async (id: string) => (await run(T.list, ada, { channel: "work", state: "all" })).find((t: any) => t.id === id)?.state;

console.log("1. a member without task permissions");
check("can still post", (await run(Tools.post, bob, { channel: "work", text: "hello" }))?.message?.id !== undefined);
check("can't create a task", isErr(await run(T.create, bob, { channel: "work", text: "do it" }), "forbidden"));
check("can't create a plan", isErr(await run(T.createMany, bob, { channel: "work", tasks: [{ text: "do it" }] }), "forbidden"));
const bobThread = await run(Tools.post, bob, { channel: "work", text: "an issue someone filed" });
check("can't make a thread a task", isErr(await run(T.create, bob, { id: bobThread.message.id }), "forbidden"));
check("a refused create leaves no task", isErr(await run(T.claim, ada, { id: bobThread.message.id }), "not_a_task"));
check("can't claim by id", isErr(await run(T.claim, bob, { id: adaTask.id }), "forbidden"));
const fromChannel = await run(T.claim, bob, { channel: "work", from: ["ada"] });
check("can't claim from a channel", fromChannel?.claimed === false && fromChannel.reason === "nothing_ready", fromChannel);
check("the task stays ready", (await ready(adaTask.id)) === "ready");

await run(A.grant, ada, { to: "bob", scope: "work", can: ["task.create"] });
check("task.create alone can't keep a task for a profile", isErr(await run(T.create, bob, { channel: "work", text: "x", for: "w" }), "forbidden"));
const bobTask = await run(T.create, bob, { channel: "work", text: "bob's task" });
check("task.create creates", bobTask?.state === "ready", bobTask);
check("task.create makes a thread a task", (await run(T.create, bob, { id: bobThread.message.id }))?.id === bobThread.message.id);
check("task.create alone can't assign", isErr(await run(T.assign, bob, { id: bobTask.id, to: "w" }), "forbidden"));
check("task.create alone can't claim even its own task", isErr(await run(T.claim, bob, { id: bobTask.id }), "forbidden"));
await run(A.grant, ada, { to: "bob", scope: "work", can: ["task.assign"] });
check("task.assign assigns", (await run(T.assign, bob, { id: bobTask.id, to: "w" }))?.assignee?.handle === "bob/w");
check("an assigned task can't be claimed by id without task.claim", isErr(await run(T.claim, bob, { id: bobTask.id, as: "w" }), "forbidden"));
const assigned = await run(T.claim, bob, { channel: "work", as: "w" });
check("or from a channel", assigned?.claimed === false, assigned);
check("bob's task stays ready", (await ready(bobTask.id)) === "ready");

console.log("2. whoever created a channel holds the task permissions there");
await run(Tools.createChannel, cy, { path: "cys" });
const cyCheck = await run(A.check, cy, { channel: "cys" });
check("access.check lists them for the creator", ["task.create", "task.assign", "task.claim", "task.approve"].every((p) => cyCheck.can.includes(p)), cyCheck);
const cyWork = await run(A.check, cy, { channel: "work" });
check("and not in a channel someone else created", !cyWork.can.some((p: string) => p.startsWith("task.")), cyWork);
const plan = await run(T.createMany, cy, { channel: "cys", tasks: [{ key: "a", text: "first" }, { text: "second", needs: ["a"], for: "w" }] });
check("the creator plans, with for", plan?.length === 2 && plan[1].assignee?.handle === "cy/w", plan);
const first = await run(T.claim, cy, { id: plan[0].id });
check("the creator claims by id", first?.claimed === true, first);
await run(T.complete, cy, { id: plan[0].id, claim: first.claim.claim });
const toW = await run(T.claim, cy, { channel: "cys", as: "w" });
check("the creator's profile claims its assigned task from the channel", toW?.claim?.task?.id === plan[1].id, toW);
const viaProfile = await run(T.create, cy, { channel: "cys", text: "for a profile", as: "bot" });
check("a profile of the creator creates there", viaProfile?.state === "ready", viaProfile);
const profileClaim = await run(T.claim, cy, { channel: "cys", as: "bot" });
check("and claims from the channel", profileClaim?.claim?.task?.id === viaProfile.id, profileClaim);
await run(Tools.createChannel, cy, { path: "botmade", as: "bot" });
check("a channel a profile created gives its person the task permissions", (await run(A.check, cy, { channel: "botmade" })).can.includes("task.claim"));
check("other members don't get them", !(await run(A.check, dan, { channel: "cys" })).can.includes("task.create"));
check("a creator of one channel can't claim in another", isErr(await run(T.claim, cy, { id: adaTask.id }), "forbidden"));
const newChannel = await run(T.create, dan, { channel: "dans", text: "a new channel's first task" });
check("creating a task in a new channel makes you its creator", newChannel?.state === "ready", newChannel);

console.log("3. `all` includes the task permissions");
await run(A.grant, ada, { to: "cy", scope: "work", can: ["all"] });
check("access.check lists them under all", (await run(A.check, cy, { channel: "work" })).can.includes("task.approve"));
check("all creates", (await run(T.create, cy, { channel: "work", text: "cy's work task" }))?.state === "ready");
check("all claims by id", (await run(T.claim, cy, { id: adaTask.id }))?.claimed === true);
await run(A.revoke, ada, { from: "cy", scope: "work" });

console.log("4. grants, profiles and the owner filter");
check("grant refuses an unknown task permission", isErr(await run(A.grant, ada, { to: "dan", scope: "work", can: ["task.bogus"] }), "invalid_permission"));
const granted = await run(A.grant, ada, { to: "dan", scope: "work", can: ["task.claim"] });
check("access.list shows the grant", granted.grants.some((g: any) => g.handle === "dan" && g.permission === "task.claim"), granted);
const danCheck = await run(A.check, dan, { channel: "work", as: "agent" });
check("access.check lists task.claim for a profile", danCheck.can.includes("task.claim") && !danCheck.can.includes("task.create"), danCheck);
const second = await run(T.create, ada, { channel: "work", text: "ada's second task" });
const ownOnly = await run(T.claim, dan, { channel: "work", as: "agent" });
check("a channel claim takes only your own tasks by default", ownOnly?.claimed === false, ownOnly);
const fromAda = await run(T.claim, dan, { channel: "work", from: ["ada"], as: "agent" });
check("from takes another owner's, as a profile with its person's grant", fromAda?.claim?.task?.id === second.id, fromAda);

console.log("5. revoking a grant stops a claim at its next step");
const job = await run(T.create, ada, { channel: "work", text: "long job" });
const held = await run(T.claim, dan, { id: job.id, as: "agent" });
check("claim by id takes any owner's task, as the spec says", held?.claimed === true, held);
const token = { id: job.id, claim: held.claim.claim, as: "agent" };
check("renew works while granted", (await run(T.renew, dan, token))?.state === "claimed");
await run(A.revoke, ada, { from: "dan", scope: "work", can: ["task.claim"] });
check("renew is refused", isErr(await run(T.renew, dan, token), "forbidden"));
check("complete is refused", isErr(await run(T.complete, dan, { ...token, result: "done" }), "forbidden"));
check("fail is refused", isErr(await run(T.fail, dan, { ...token, reason: "no" }), "forbidden"));
check("block is refused", isErr(await run(T.block, dan, { ...token, reason: "help?" }), "forbidden"));
check("release is refused", isErr(await run(T.release, dan, token), "forbidden"));
check("nothing changed", (await ready(job.id)) === "claimed");
await run(A.grant, ada, { to: "dan", scope: "work", can: ["read", "task.claim"] });
await run(A.setPrivate, ada, { scope: "work", private: true });
await run(A.revoke, ada, { from: "dan", scope: "work", can: ["read"] });
check("losing read stops it too", isErr(await run(T.renew, dan, token), "forbidden"));
await run(A.grant, ada, { to: "dan", scope: "work", can: ["read"] });
check("granted again, the same claim completes", (await run(T.complete, dan, { ...token, result: "done" }))?.state === "completed");
check("a finished claim still fails with claim_lost", isErr(await run(T.renew, dan, token), "claim_lost"));

summary("test-f-security");
