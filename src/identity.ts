/**
 * Actors: who a message is attributed to.
 *
 * A principal is a member of the Executor organization: `user:<user id>`,
 * from `Session.current`, so authorship comes from Executor's own sign-in and
 * no account needs linking. A profile is a named agent acting for a member:
 * `user:<id>+<profile>`, handle `<member>/<profile>`, introduced by its first
 * write. The board itself is `board`; synced GitHub users (a later phase) are
 * `github:<id>`.
 */
import { Effect } from "effect";
import { ensureAdmin } from "./access.ts";
import type { Caller, OrgRole } from "./caller.ts";
import type { Db } from "./db.ts";
import { boardError, pure, type BoardError } from "./errors.ts";
import { baseHandle, handleChoice, validateHandle } from "./handles.ts";

export type Actor = {
  id: string;
  principal: string;
  profile: string | null;
  handle: string;
  displayName: string | null;
  /** The principal's organization role as its session gave it; null where the host gave none. */
  orgRole: OrgRole | null;
};

export const principalId = (userId: string) => `user:${userId}`;

/** The board itself, for changes nobody made directly, such as a lapsed lease. */
export const BOARD_ACTOR: Actor = {
  id: "board",
  principal: "board",
  profile: null,
  handle: "board",
  displayName: "Board",
  orgRole: null,
};

/**
 * Whether an actor id is a profile's, `<principal>+<profile>`, as writing with
 * `as` makes it; anything else is a principal or the board itself. Agents act
 * as profiles by convention (and from an agent, a write must say which: see
 * acting.ts). This one rule decides where untrusted content is kept from
 * agents in later phases.
 */
export const isProfileId = (id: string) => id.includes("+");

/** A profile changes only what it wrote; a principal also what its profiles wrote. */
export function canModify(actor: Actor, authorId: string): boolean {
  if (authorId === actor.id) return true;
  return actor.profile === null && authorId.startsWith(`${actor.principal}+`);
}

type MemberRow = { handle: string; display_name: string | null; org_role: OrgRole | null };

const memberRow = (db: Db, principal: string) =>
  db.first<MemberRow>("SELECT handle, display_name, org_role FROM actors WHERE id = ?", principal);

/** The first of a base handle's choices no other member has. */
export const uniqueHandle = (db: Db, base: string, principal: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    for (let n = 1; ; n++) {
      const handle = handleChoice(base, n);
      const taken = yield* db.first(
        "SELECT 1 FROM actors WHERE handle_lower = ? AND profile IS NULL AND id != ?",
        handle,
        principal,
      );
      if (!taken) return handle;
    }
  });

/** The member, or one of their profiles, as an Actor. */
function actorFor(caller: Caller, member: { handle: string; displayName: string | null }, profile: string | null): Actor {
  const principal = principalId(caller.userId);
  const orgRole = caller.role ?? null;
  if (profile === null) return { id: principal, principal, profile: null, ...member, orgRole };
  return { id: `${principal}+${profile}`, principal, profile, handle: `${member.handle}/${profile}`, displayName: null, orgRole };
}

/**
 * The caller's actor without writing anything, for reads. A member the board
 * hasn't seen yet gets the handle they would get now; another member's first
 * write can still take it first.
 */
export const describeActor = (db: Db, caller: Caller, profile: string | null): Effect.Effect<Actor> =>
  Effect.gen(function* () {
    const principal = principalId(caller.userId);
    const row = yield* memberRow(db, principal);
    const handle = row?.handle ?? (yield* uniqueHandle(db, baseHandle(caller), principal));
    return actorFor(caller, { handle, displayName: caller.name ?? null }, profile);
  });

/**
 * Record the caller (and their profile, when acting as one) and return the
 * actor. The member's handle is made on first sight and kept; their display
 * name and role follow their session. A profile is introduced by its first
 * write. Runs inside the write's transaction.
 */
export const ensureActor = (db: Db, caller: Caller, profile: string | null, now: number): Effect.Effect<Actor> =>
  Effect.gen(function* () {
    const principal = principalId(caller.userId);
    const name = caller.name ?? null;
    const role = caller.role ?? null;
    const row = yield* memberRow(db, principal);
    let handle = row?.handle;
    if (handle === undefined) {
      handle = yield* uniqueHandle(db, baseHandle(caller), principal);
      yield* db.run(
        `INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, org_role, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
        principal,
        principal,
        handle,
        handle,
        name,
        role,
        now,
        now,
      );
    } else if (row!.display_name !== name || row!.org_role !== role) {
      yield* db.run("UPDATE actors SET display_name = ?, org_role = ?, updated_at = ? WHERE id = ?", name, role, now, principal);
    }
    yield* ensureAdmin(db, principal, now);
    const actor = actorFor(caller, { handle, displayName: name }, profile);
    if (profile !== null) {
      yield* db.run(
        `INSERT INTO actors (id, principal, profile, handle, handle_lower, display_name, org_role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        actor.id,
        principal,
        profile,
        actor.handle,
        actor.handle,
        now,
        now,
      );
    }
    return actor;
  });

/**
 * Change a member's handle, and their profiles' with it. Mentions are stored
 * by actor id, so they follow. Runs inside the write's transaction.
 */
export const setHandle = (db: Db, actor: Actor, raw: string, now: number): Effect.Effect<Actor, BoardError> =>
  Effect.gen(function* () {
    if (actor.profile !== null) {
      return yield* boardError("not_as_profile", "A profile can't rename its member; change your handle as yourself.");
    }
    const handle = yield* pure(() => validateHandle(raw));
    if (handle === actor.handle) return actor;
    if ((yield* uniqueHandle(db, handle, actor.principal)) !== handle) {
      return yield* boardError("handle_taken", `Another member already uses the handle "${handle}".`);
    }
    yield* db.run("UPDATE actors SET handle = ?, handle_lower = ?, updated_at = ? WHERE id = ?", handle, handle, now, actor.principal);
    yield* db.run(
      `UPDATE actors SET handle = ? || '/' || profile, handle_lower = ? || '/' || profile, updated_at = ?
       WHERE principal = ? AND profile IS NOT NULL`,
      handle,
      handle,
      now,
      actor.principal,
    );
    return { ...actor, handle };
  });

/**
 * Resolve a handle filter to actor ids. "ada" matches ada only; "ada/" also
 * matches every profile under ada.
 */
export const actorsForHandle = (db: Db, raw: string): Effect.Effect<string[]> => {
  const trimmed = raw.trim().replace(/^@/, "");
  // An actor id, such as `user:…` or `github:123`, names one actor exactly, case and all.
  if (trimmed.includes(":")) return Effect.succeed([trimmed]);
  const handle = trimmed.toLowerCase();
  const rows = handle.endsWith("/")
    ? db.all<{ id: string }>(
        "SELECT id FROM actors WHERE handle_lower = ? OR (handle_lower >= ? AND handle_lower < ?)",
        handle.slice(0, -1),
        `${handle.slice(0, -1)}/`,
        `${handle.slice(0, -1)}0`,
      )
    : db.all<{ id: string }>("SELECT id FROM actors WHERE handle_lower = ?", handle);
  return Effect.map(rows, (r) => r.map((row) => row.id));
};

/** An actor as tools report it. */
export function actorOut(actor: Pick<Actor, "id" | "principal" | "profile" | "handle" | "displayName">) {
  return {
    id: actor.id,
    principal: actor.principal,
    ...(actor.profile ? { profile: actor.profile } : {}),
    handle: actor.handle,
    ...(actor.displayName ? { displayName: actor.displayName } : {}),
  };
}
