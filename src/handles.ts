/**
 * Handles and profile names, as plain functions.
 *
 * Executor gives the board a member's user id, name and email, not a
 * username. So a member's handle is made the first time the board sees them:
 * the local part of their email (`ada@example.com` is `ada`, `ada+x@…` too),
 * else their name (`Ada Lovelace` is `ada-lovelace`), else `member`; then
 * `-2`, `-3`… until no other member has it. It stays as made, whatever
 * happens to the email later, until the member changes it with `handle.set`.
 */
import { boardError } from "./errors.ts";

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROFILE = /^[a-z][a-z0-9-]{0,31}$/;
export const MAX_HANDLE = 32;

/** Handles that name something other than a member: the board itself and synced GitHub users (`github/<login>`). */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set(["board", "github"]);

export function normalizeHandle(raw: string): string | null {
  const handle = raw.trim().toLowerCase().replace(/^@/, "");
  return HANDLE.test(handle) ? handle : null;
}

/** A handle a member may choose: well formed and not reserved. Throws a BoardError. */
export function validateHandle(raw: string): string {
  const handle = normalizeHandle(raw);
  if (handle === null) {
    throw boardError(
      "invalid_handle",
      `Handles use up to ${MAX_HANDLE} lowercase letters, numbers, _ and -, and start with a letter or number: "${raw}".`,
    );
  }
  if (RESERVED_HANDLES.has(handle)) throw boardError("handle_reserved", `"${handle}" names the board's own actors; pick another.`);
  return handle;
}

export function normalizeProfile(raw: string): string {
  const profile = raw.trim().toLowerCase();
  if (!PROFILE.test(profile)) {
    throw boardError(
      "invalid_profile",
      `Profile names start with a letter and use up to 32 letters, numbers and hyphens: "${raw}".`,
    );
  }
  return profile;
}

/** Text as a handle: lowercase, other characters as `-`, starting with a letter or number. */
function slug(text: string): string | null {
  const handle = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, MAX_HANDLE)
    .replace(/-+$/, "");
  return HANDLE.test(handle) && !RESERVED_HANDLES.has(handle) ? handle : null;
}

/** The handle a member starts with, before it's made unique. */
export function baseHandle(who: { readonly email?: string | undefined; readonly name?: string | undefined }): string {
  const local = who.email?.split("@")[0]?.split("+")[0];
  return (local ? slug(local) : null) ?? (who.name ? slug(who.name) : null) ?? "member";
}

/** The `n`th choice for a base handle: the base, then `base-2`, `base-3`…, within the length limit. */
export function handleChoice(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, MAX_HANDLE - suffix.length)}${suffix}`;
}
