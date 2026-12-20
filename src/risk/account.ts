/**
 * The Cloudflare account the risk classifier runs on: an `app` account, linked
 * once by an admin for everyone, since scoring runs in background work with
 * no caller. Declared `many` so the board can tell "none linked" (an empty
 * list) from a call that fails: with none, nothing is scored (scoring.ts).
 * With several, the oldest is used.
 *
 * Settle `hosts` and the fields before anyone links an account: changing
 * either later makes every account reconnect. The token is the field that
 * isn't plain, so the account's `http` sends it as the bearer token.
 */
import { Accounts, Provider } from "apps";
import { Effect } from "effect";

export const Cloudflare = Provider.apiKey({
  name: "Cloudflare Workers AI",
  label: "API token",
  guide: `The board sends text agents may act on (task roots, replies in task threads, inbound GitHub content and attachment names) to Cloudflare's Clef decision model on Workers AI, and records how likely it is to be a prompt injection. Private channels aren't sent unless a risk policy turns \`scorePrivate\` on. The score is a signal, not a gate.`,
  fields: {
    accountId: {
      label: "Account ID",
      plain: true,
      description:
        "Your Cloudflare account ID: open the [Cloudflare dashboard](https://dash.cloudflare.com/), choose the account, and copy **Account ID** from the account home page (32 hexadecimal characters).",
    },
    token: {
      label: "API token",
      description:
        "Create one under [API Tokens](https://dash.cloudflare.com/profile/api-tokens) with **Create Token**, then **Create Custom Token**, and the account permissions **Workers AI: Read** and **Workers AI: Edit**, limited to this account. Nothing else is needed.",
    },
  },
  hosts: ["api.cloudflare.com"],
});

export const accounts = Accounts.declare({ app: { classifier: Provider.many(Cloudflare) } });

/** The linked classifier account, or undefined when none is. Fails when Executor can't say. */
export const classifierAccount = Effect.map(accounts.app.classifier, (linked) => linked[0]);

/**
 * Whether a classifier is linked, for a write's follow-up and `risk.status`.
 * When Executor can't say, it counts as linked: scoring then starts, finds
 * out for itself, and retries (workflow.ts), so nothing is dropped as unlinked
 * by mistake.
 */
export const classifierLinked = classifierAccount.pipe(
  Effect.map((account) => account !== undefined),
  Effect.catch(() => Effect.succeed(true)),
);
