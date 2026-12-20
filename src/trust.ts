/**
 * Trust for content synced in from GitHub (legacy trust.ts, Vouch lists and
 * trust policies) comes with sync in phase 5. Until then every message is
 * written on the board, and board content is trusted, so these seams answer
 * that. Tasks, approvals, risk and inbox delivery already call them where
 * legacy did, so phase 5 changes only this file.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import type { BoardError } from "./errors.ts";

export type Trust = "trusted" | "quarantined" | "denounced";
export type MessageTrust = { trust: Trust; trustReason: string };

/** SQL true when the message `idExpr` names is board content or trusted GitHub content. */
export const trustedSql = (_idExpr: string): string => "1";

/** The trust of an external message; board content has none. */
export const trustOfMessage = (_db: Db, _id: string): Effect.Effect<MessageTrust | undefined> => Effect.succeed(undefined);

/**
 * Fail `external_root` unless the thread rooted at `root` may be worked as a
 * task: board content, or trusted GitHub content. Converting a thread, every
 * claim step and approving check this.
 */
export const requireTrustedRoot = (
  _db: Db,
  _root: string,
  _doing: "convert" | "claim" | "approve",
): Effect.Effect<void, BoardError> => Effect.void;
