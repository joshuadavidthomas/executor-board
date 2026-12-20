/**
 * GitHub deliveries. Executor gives each linked GitHub account its own
 * address, `/webhooks/github/<subscription>`, and calls `register` with it
 * when the account is linked: the board notes it and registers the webhooks
 * of linked repositories that lack one (hooks.ts). Unlinking the account
 * deletes the hooks it registered; deliveries to its address then get 410.
 *
 * Every repository hook is signed with the app's generated
 * `GITHUB_HOOK_SECRET`, which Executor checks before `handle` runs, and
 * GitHub's delivery id is claimed first, so a redelivery isn't applied twice.
 * `handle` applies one delivery in one transaction, then starts risk scoring
 * for what it queued; a push touching the Vouch list starts a reread.
 */
import { Webhooks } from "apps";
import { Clock, Effect, Schema } from "effect";
import { Db } from "../db.ts";
import { RiskScoring, scoreQueued } from "../risk/scoring.ts";
import { applyDelivery, syncsEvent, type Delivery } from "./deliveries.ts";
import { accounts } from "./github.ts";
import { recordHookUrl, removeAccountHooks, reposWithoutHook, setUpHook } from "./hooks.ts";
import { settings } from "./settings.ts";
import { touchesVouchList, type Push } from "./vouch.ts";
import { GitHubSync } from "./workflow.ts";

/** How many linked repositories an account's link registers hooks for at once; the hourly sweep does the rest. */
const HOOKS_ON_LINK = 20;

const parse = (body: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
};

/** Apply one verified delivery. Events the board doesn't sync, such as `ping`, are taken and ignored. */
const handle = (event: string, id: string, payload: unknown) =>
  Effect.gen(function* () {
    if (!payload || typeof payload !== "object") return;
    if (event === "push") {
      const push = payload as Push;
      const repo = push.repository?.full_name.toLowerCase();
      if (repo && touchesVouchList(push)) yield* (yield* GitHubSync).syncRepo(repo, `push:${id}`);
      return;
    }
    if (!syncsEvent(event)) return;
    const db = yield* Db;
    const now = yield* Clock.currentTimeMillis;
    yield* db.transaction(applyDelivery(db, event, payload as Delivery, now));
    yield* scoreQueued(db, yield* RiskScoring);
  });

const header = (headers: Readonly<Record<string, string | undefined>>, name: string) => headers[name] ?? "";

export const GitHubWebhooks = Webhooks.make({
  account: accounts.app.github,
  path: "/webhooks/github",
  state: Schema.Struct({ url: Schema.String }),
  signature: Webhooks.hmacSha256({ header: "x-hub-signature-256", prefix: "sha256=" }),
  secret: settings.GITHUB_HOOK_SECRET,
  id: (delivery) => header(delivery.headers, "x-github-delivery") || crypto.randomUUID(),
  register: ({ account, callbackUrl, secret }) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const now = yield* Clock.currentTimeMillis;
      yield* db.transaction(recordHookUrl(db, account.id, callbackUrl, now));
      for (const repo of yield* reposWithoutHook(db, HOOKS_ON_LINK)) yield* setUpHook(db, account, secret, repo);
      return { url: callbackUrl };
    }),
  unregister: ({ account }) => Effect.flatMap(Db, (db) => removeAccountHooks(db, account, account.id)),
  handle: ({ delivery }) =>
    handle(header(delivery.headers, "x-github-event"), header(delivery.headers, "x-github-delivery"), parse(delivery.body)),
});
