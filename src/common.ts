import { array, string, type MutationContext, type QueryContext } from "apps";
import type { Actor, IdentityAccount } from "./identity.js";
import type { requirements } from "./requirements.js";

export type Q = QueryContext<typeof requirements>;
export type M = MutationContext<typeof requirements>;

export const account = (ctx: Q | M): IdentityAccount => ctx.user.accounts.identity as unknown as IdentityAccount;

export const As = string({
  description:
    "Write as a named profile of yours, such as `fixer-1`, shown as `fixer-1 via <you>`. Give parallel agents their own profiles. Omit to write as yourself.",
}).optional();

export const LabelFilters = array(string()).optional();

/** The board itself, for changes nobody made directly, such as a lapsed lease. */
export const BOARD_ACTOR: Actor = { id: "board", principal: "board", profile: null, handle: "board", displayName: "Board" };

export function actorOut(actor: Actor) {
  return {
    id: actor.id,
    principal: actor.principal,
    ...(actor.profile ? { profile: actor.profile } : {}),
    handle: actor.handle,
    ...(actor.displayName ? { displayName: actor.displayName } : {}),
  };
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

