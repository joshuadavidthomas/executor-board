import { XMarkIcon } from "@heroicons/react/16/solid";
import { useState } from "react";
import { attempt, live, m, mutate, schemas, useLive } from "./api.js";
import { Button } from "./components.js";
import { Avatar, Who } from "./format.js";

const ROLES = {
  member: { label: "Can post", can: ["read", "post", "react", "label"] },
  worker: {
    label: "Can run tasks",
    can: ["read", "post", "react", "label", "task.create", "task.assign", "task.claim"],
  },
  reader: { label: "Can read", can: ["read"] },
  manager: { label: "Manages", can: ["all"] },
} as const;
type Role = keyof typeof ROLES;

function roleOf(perms: string[]): string {
  if (perms.includes("all") || perms.includes("manage")) return "Manages";
  if (perms.includes("task.claim") && perms.includes("task.create")) return "Can run tasks";
  if (perms.includes("post")) return "Can post";
  if (perms.length === 1 && perms[0] === "read") return "Can read";
  return perms.join(", ");
}

const FIELD =
  "w-full rounded-lg bg-white px-2.5 py-1.5 text-base/6 ring-1 ring-zinc-950/10 placeholder:text-zinc-400 focus:outline-2 focus:-outline-offset-1 focus:outline-blue-500 sm:text-sm/6";

/** Who can see and write in a channel, for people who manage it. */
export function AccessPanel({ channel }: { channel: string }) {
  const { data } = useLive(live.access(channel));
  const check = useLive(live.check(channel));
  const [handle, setHandle] = useState("");
  const [role, setRole] = useState<Role>("member");
  const isPrivate = check.data?.private ?? false;
  const ownPrivate = data?.private.includes(channel) ?? false;

  // One row per person per scope that covers this channel.
  const rows = new Map<string, { handle: string; scope: string; perms: string[] }>();
  for (const g of data?.grants ?? []) {
    const key = `${g.principal} ${g.scope}`;
    const row = rows.get(key) ?? { handle: g.handle, scope: g.scope, perms: [] };
    row.perms.push(g.permission);
    rows.set(key, row);
  }

  return (
    <section aria-labelledby="access-title" className="mb-4 rounded-xl bg-zinc-50 p-4 ring-1 ring-zinc-950/5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 id="access-title" className="text-base/7 font-semibold sm:text-sm/6">
            Access
          </h2>
          <p className="text-sm/6 text-zinc-500">
            {isPrivate
              ? ownPrivate
                ? "Only the people below can see this channel."
                : "A private parent hides this channel; only the people below can see it."
              : "Every member can read and post here. Grants below add running tasks and managing."}
          </p>
        </div>
        {(!isPrivate || ownPrivate) && (
          <Button
            onClick={() =>
              void attempt(() => mutate(m.setPrivate, { scope: channel, private: !isPrivate }, schemas.access))
            }
          >
            {isPrivate ? "Open to everyone" : "Make private"}
          </Button>
        )}
      </div>

      <ul role="list" className="mt-3 divide-y divide-zinc-950/5">
        {[...rows.values()].map((r) => (
          <li key={`${r.handle} ${r.scope}`} className="flex items-center gap-3 py-2">
            <Avatar handle={r.handle} />
            <div className="min-w-0 flex-1 text-base/6 sm:text-sm/6">
              <Who handle={r.handle} />
              <p className="text-sm/5 text-zinc-500">
                {roleOf(r.perms)}
                {r.scope !== channel && <span className="font-mono"> · {r.scope === "/" ? "whole board" : r.scope}</span>}
              </p>
            </div>
            {r.scope === channel && (
              <button
                type="button"
                aria-label={`Remove ${r.handle}`}
                title="Remove"
                className="relative grid size-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-950/5 hover:text-zinc-950"
                onClick={() => void attempt(() => mutate(m.revoke, { from: r.handle, scope: channel }, schemas.access))}
              >
                <span className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden" aria-hidden="true" />
                <XMarkIcon className="size-4 fill-current" />
              </button>
            )}
          </li>
        ))}
      </ul>

      <form
        className="mt-3 flex flex-wrap gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          const to = handle.trim();
          if (!to) return;
          const done = await attempt(() => mutate(m.grant, { to, scope: channel, can: [...ROLES[role].can] }, schemas.access));
          if (done) setHandle("");
        }}
      >
        <label className="min-w-40 flex-1">
          <span className="sr-only">Member handle</span>
          <input name="handle" className={FIELD} placeholder="Handle, such as ada" value={handle} onChange={(e) => setHandle(e.target.value)} />
        </label>
        <label>
          <span className="sr-only">Access</span>
          <select name="role" className={FIELD} value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {Object.entries(ROLES).map(([key, r]) => (
              <option key={key} value={key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit">Add</Button>
      </form>
    </section>
  );
}
