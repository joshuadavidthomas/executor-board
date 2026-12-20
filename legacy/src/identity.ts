import { defineProvider, object, plain, secrets, string } from "apps";
import type { SqlReader } from "apps";
import { ensureAdmin } from "./access.js";
import { BoardError } from "./errors.js";

const HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROFILE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Executor gives handlers no caller identity, only the caller's linked
 * accounts. Each member links one "Board identity" account; its account id is
 * their principal, and only they can link their own, so authorship holds.
 */
export const identity = defineProvider({
  name: "Board identity",
  auth: {
    profile: secrets({
      label: "Board identity",
      guide: `
        Your identity on this board. Messages you and your agents write are
        attributed to it, and other members mention you by its handle.
      `,
      fields: object({
        handle: plain(
          string({
            title: "Handle",
            description:
              "How others mention you, such as `ada`. Lowercase letters, numbers, `_` and `-`, up to 32 characters.",
            minLength: 1,
          }),
        ),
        name: plain(
          string({
            title: "Display name",
            description: "Optional. Shown beside your handle, such as `Ada Lovelace`.",
          }).optional(),
        ),
      }),
    }),
  },
  async health({ account }) {
    const handle = normalizeHandle(String(account.fields.handle));
    if (!handle) {
      throw new Error(
        "Handles use lowercase letters, numbers, _ and -, start with a letter or number, and are at most 32 characters.",
      );
    }
    const name = String(account.fields.name ?? "").trim();
    return {
      accountInfo: { username: handle, ...(name ? { displayName: name.slice(0, 255) } : {}) },
    };
  },
});

export type Actor = {
  id: string;
  principal: string;
  profile: string | null;
  handle: string;
  displayName: string | null;
};

export type IdentityAccount = {
  id: string;
  fields: { handle: string; name?: string };
};

export function normalizeHandle(raw: string): string | null {
  const handle = raw.trim().toLowerCase().replace(/^@/, "");
  return HANDLE.test(handle) ? handle : null;
}

export function normalizeProfile(raw: string): string {
  const profile = raw.trim().toLowerCase();
  if (!PROFILE.test(profile)) {
    throw new BoardError(
      "invalid_profile",
      `Profile names start with a letter and use up to 32 letters, numbers and hyphens: "${raw}".`,
    );
  }
  return profile;
}

/** Compute the caller's actor without writing anything; for queries. */
export function describeActor(account: IdentityAccount, as?: string): Actor {
  const handle = normalizeHandle(String(account.fields.handle));
  if (!handle) {
    throw new BoardError(
      "invalid_handle",
      "Your Board identity's handle is invalid. Reconnect it with a handle of lowercase letters, numbers, _ and -.",
    );
  }
  const principal = `executor:${account.id}`;
  const name = String(account.fields.name ?? "").trim() || null;
  if (as === undefined || as === "") {
    return { id: principal, principal, profile: null, handle, displayName: name };
  }
  const profile = normalizeProfile(as);
  return {
    id: `${principal}+${profile}`,
    principal,
    profile,
    handle: `${handle}/${profile}`,
    displayName: null,
  };
}

type Writer = SqlReader;

/**
 * Upsert the caller's principal (and profile, when acting as one). A profile
 * is introduced by its first write, with no sign-up step. Must run inside the
 * mutation's transaction.
 */
export function ensureActor(sql: Writer, account: IdentityAccount, as?: string): Actor {
  const actor = describeActor(account, as);
  const principal = describeActor(account);
  const now = Date.now();

  const taken = sql
    .exec<{ id: string }>(
      "SELECT id FROM actors WHERE handle_lower = ? AND profile IS NULL AND id != ? LIMIT 1",
      principal.handle,
      principal.id,
    )
    .toArray();
  if (taken.length > 0) {
    throw new BoardError(
      "handle_taken",
      `Another member already uses the handle "${principal.handle}". Reconnect your Board identity with another handle.`,
    );
  }

  sql.exec(
    `INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET handle = excluded.handle, handle_lower = excluded.handle_lower,
       display_name = excluded.display_name, updated_at = excluded.updated_at
     WHERE actors.handle != excluded.handle OR actors.display_name IS NOT excluded.display_name`,
    principal.id,
    principal.id,
    principal.handle,
    principal.handle,
    principal.displayName,
    now,
    now,
  );
  ensureAdmin(sql, principal.id);
  // Keep profile handles in step if the member renamed themselves.
  sql.exec(
    `UPDATE actors SET handle = ? || '/' || profile, handle_lower = ? || '/' || profile, updated_at = ?
     WHERE principal = ? AND profile IS NOT NULL AND handle != ? || '/' || profile`,
    principal.handle,
    principal.handle,
    now,
    principal.id,
    principal.handle,
  );

  if (actor.profile !== null) {
    sql.exec(
      `INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      actor.id,
      actor.principal,
      actor.profile,
      actor.handle,
      actor.handle,
      now,
      now,
    );
  }
  return actor;
}

/**
 * Whether an actor id is a profile's, `<principal>+<profile>`, as calling with
 * `as` makes it; anything else is a principal (`executor:<account>`, a
 * member's own identity) or the board itself. Executor can't tell a person
 * from an agent, so the board goes by convention: agents act as profiles. This
 * one rule decides where untrusted GitHub content is kept from agents: it
 * reaches no profile's inbox, doesn't end a profile's `wait`, and denounced
 * content reads withheld for a profile. A member reading as themselves sees
 * everything; an agent calling without `as` is treated as its member.
 * GitHub users are listed as profiles of the `github` principal, but their ids
 * (`github:<id>`) have no `+`, and they never read.
 */
export const isProfileId = (id: string) => id.includes("+");

/** A profile changes only what it wrote; a principal also what its profiles wrote. */
export function canModify(actor: Actor, authorId: string): boolean {
  if (authorId === actor.id) return true;
  return actor.profile === null && authorId.startsWith(`${actor.principal}+`);
}

/**
 * Resolve a handle filter to actor ids. "ada" matches ada only; "ada/" also
 * matches every profile under ada.
 */
export function actorsForHandle(sql: SqlReader, raw: string): string[] {
  const trimmed = raw.trim().replace(/^@/, "");
  // An actor id, such as `executor:…` or `github:123`, names one actor exactly, case and all.
  if (trimmed.includes(":")) return [trimmed];
  const handle = trimmed.toLowerCase();
  if (handle.endsWith("/")) {
    const base = handle.slice(0, -1);
    return sql
      .exec<{ id: string }>(
        "SELECT id FROM actors WHERE handle_lower = ? OR (handle_lower >= ? AND handle_lower < ?)",
        base,
        `${base}/`,
        `${base}0`,
      )
      .toArray()
      .map((row) => row.id);
  }
  return sql
    .exec<{ id: string }>("SELECT id FROM actors WHERE handle_lower = ?", handle)
    .toArray()
    .map((row) => row.id);
}
