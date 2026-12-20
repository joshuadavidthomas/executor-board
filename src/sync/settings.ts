/** Sync's one setting: the secret repository webhooks are signed with, which Executor makes. */
import { Settings } from "apps";
import { Effect, type Redacted } from "effect";

export const settings = Settings.declare({
  GITHUB_HOOK_SECRET: Settings.generated({
    description: "Signs the webhooks the board registers on synced repositories. Executor makes it; nobody needs to see it.",
  }),
});

/** The secret, or undefined when Executor hasn't made it (a test that doesn't set it). */
export const hookSecret: Effect.Effect<Redacted.Redacted<string> | undefined> = Effect.orElseSucceed(
  settings.GITHUB_HOOK_SECRET,
  () => undefined,
);
