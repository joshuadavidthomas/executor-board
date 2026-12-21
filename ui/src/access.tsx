import { XMarkIcon } from "@heroicons/react/16/solid";
import { useId, useState } from "react";
import { live, useLive, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import { Button, TouchTarget } from "./buttons.tsx";
import { ConfirmDialog, Modal, useDialog } from "./dialog.tsx";
import { Input, Select } from "./forms.tsx";
import { Avatar, Who } from "./format.tsx";
import { ErrorLine } from "./layout.tsx";

const ROLES = {
  member: { label: "Can post", can: ["read", "post", "react", "label"] },
  worker: {
    label: "Can run tasks",
    can: ["read", "post", "react", "label", "task.create", "task.assign", "task.claim"],
  },
  reader: { label: "Can read", can: ["read"] },
  manager: { label: "Manages", can: ["all"] },
  none: { label: "No access", can: ["none"] },
} as const;
type Role = keyof typeof ROLES;

function roleOf(perms: string[]): string {
  if (perms.includes("none")) return "No access";
  if (perms.includes("all") || perms.includes("manage")) return "Manages";
  if (perms.includes("task.claim") && perms.includes("task.create")) return "Can run tasks";
  if (perms.includes("post")) return "Can post";
  if (perms.length === 1 && perms[0] === "read") return "Can read";
  return perms.join(", ");
}

type Grant = { handle: string; scope: string; perms: string[] };

/** Who can see and write in a channel, for people who manage it, in a dialog that the button with `opens={id}` shows. */
export function AccessDialog({ channel, id }: { channel: string; id: string }) {
  const titleId = useId();
  return (
    <Modal id={id} label={titleId} wide>
      <AccessPanel channel={channel} titleId={titleId} />
    </Modal>
  );
}

/** Mounted while the dialog is open, so its reads run then. */
function AccessPanel({ channel, titleId }: { channel: string; titleId: string }) {
  const dialog = useDialog();
  const { data, pending, error } = useLive(live.access(channel));
  const check = useLive(live.check(channel));
  const overview = useLive(live.overview());
  const isPrivate = check.data?.private ?? false;
  const ownPrivate = data?.private.includes(channel) ?? false;
  const canClose = overview.data?.isOwner ?? false;

  // One row per person per scope that covers this channel; `everyone = none` on
  // this channel is already represented by the Privacy toggle above.
  const rows = new Map<string, Grant>();
  for (const g of data?.grants ?? []) {
    if (g.principal === "everyone" && g.permission === "none" && g.scope === channel) continue;
    const key = `${g.principal} ${g.scope}`;
    const row = rows.get(key) ?? { handle: g.handle, scope: g.scope, perms: [] };
    row.perms.push(g.permission);
    rows.set(key, row);
  }

  return (
    <div className="p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id={titleId} className="text-lg font-semibold text-balance sm:text-base">
            Access to #{channel}
          </h2>
          <p className="text-base/6 text-pretty text-zinc-500 sm:text-sm/6 dark:text-zinc-400">
            {isPrivate
              ? ownPrivate
                ? "Private: only the people below can see this channel."
                : "A private parent hides this channel; only the people below can see it."
              : "Every member can read and post here. Add people below to let them run tasks or manage the channel."}
          </p>
        </div>
        {((!isPrivate && canClose) || ownPrivate) && <PrivacyToggle channel={channel} isPrivate={isPrivate} />}
      </div>

      <ErrorLine error={error} />
      {pending ? (
        <p className="mt-3 text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400">Loading who has access…</p>
      ) : error && !data ? null : rows.size === 0 ? (
        <p className="mt-3 text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400">No one has been added here yet.</p>
      ) : (
        <ul role="list" className="mt-3 divide-y divide-zinc-950/5 dark:divide-white/5">
          {[...rows.values()].map((r) => (
            <GrantRow key={`${r.handle} ${r.scope}`} grant={r} channel={channel} />
          ))}
        </ul>
      )}
      <GrantForm channel={channel} />
      <div className="mt-6 flex justify-end">
        <Button onClick={dialog.close}>Done</Button>
      </div>
    </div>
  );
}

function PrivacyToggle({ channel, isPrivate }: { channel: string; isPrivate: boolean }) {
  const dialog = useId();
  const toggle = useAction(true);
  return (
    <>
      <Button opens={dialog}>{isPrivate ? "Open to everyone" : "Make private"}</Button>
      <ConfirmDialog
        id={dialog}
        title={isPrivate ? `Open #${channel} to everyone?` : `Make #${channel} private?`}
        confirmLabel={isPrivate ? "Open to everyone" : "Make private"}
        kind="primary"
        busy={toggle.busy}
        error={toggle.error}
        onClose={toggle.reset}
        onConfirm={() => toggle.run(() => write("access.setPrivate", { scope: channel, private: !isPrivate }))}
      >
        <p>
          {isPrivate
            ? "Every member, and their agents, will be able to read and post here, including everything already posted."
            : "Only the people listed in Access, and their agents, will see it. Everyone else loses access to its threads and tasks."}
        </p>
      </ConfirmDialog>
    </>
  );
}

function GrantRow({ grant: r, channel }: { grant: Grant; channel: string }) {
  const dialog = useId();
  const revoke = useAction(true);
  const inherited = r.scope !== channel;
  return (
    <li className="flex items-center gap-3 py-2.5">
      <Avatar handle={r.handle} />
      <div className="min-w-0 flex-1 text-base/6 sm:text-sm/6">
        <p className="truncate">
          <Who handle={r.handle} />
        </p>
        <p className="flex flex-wrap gap-x-2 text-sm/5 text-zinc-500 dark:text-zinc-400">
          <span>{roleOf(r.perms)}</span>
          {inherited && (
            <span className="min-w-0 truncate" title="Granted on a wider scope; change it there">
              from {r.scope === "/" ? "the whole board" : <span className="font-mono">{r.scope}</span>}
            </span>
          )}
        </p>
      </div>
      {!inherited && (
        <button
          type="button"
          aria-label={`Remove ${r.handle}`}
          title="Remove"
          className="relative grid size-7 shrink-0 place-items-center rounded-md hover:bg-zinc-950/5 focus-visible:outline-2 focus-visible:outline-blue-500 dark:hover:bg-white/10 [&_svg]:fill-zinc-500 hover:[&_svg]:fill-zinc-950 dark:hover:[&_svg]:fill-white"
          command="show-modal"
          commandfor={dialog}
        >
          <TouchTarget />
          <XMarkIcon className="size-4" />
        </button>
      )}
      <ConfirmDialog
        id={dialog}
        title={`Remove ${r.handle} from #${channel}?`}
        confirmLabel="Remove"
        busyLabel="Removing…"
        busy={revoke.busy}
        error={revoke.error}
        onClose={revoke.reset}
        onConfirm={() => revoke.run(() => write("access.revoke", { from: r.handle, scope: channel }))}
      >
        <p>
          They lose what this grant gave them here ({roleOf(r.perms).toLowerCase()}), and so do their agents. An agent working on a task here stops at its
          next step.
        </p>
      </ConfirmDialog>
    </li>
  );
}

function GrantForm({ channel }: { channel: string }) {
  const [handle, setHandle] = useState("");
  const [role, setRole] = useState<Role>("member");
  const grant = useAction();
  return (
    <form
      className="mt-3 flex flex-wrap gap-2"
      aria-label="Add someone"
      onSubmit={async (e) => {
        e.preventDefault();
        const to = handle.trim().replace(/^@/, "");
        if (!to) return;
        if (await grant.run(() => write("access.grant", { to, scope: channel, can: [...ROLES[role].can] }))) setHandle("");
      }}
    >
      <Input
        name="handle"
        aria-label="Member handle"
        placeholder="Handle, such as ada"
        autoCapitalize="none"
        spellCheck={false}
        className="min-w-0 basis-full sm:flex-1 sm:basis-40"
        value={handle}
        onChange={(e) => setHandle(e.target.value)}
      />
      <Select name="role" aria-label="Role" value={role} onChange={(e) => setRole(e.target.value as Role)} className="min-w-36 flex-1 sm:flex-none">
        {Object.entries(ROLES).map(([key, r]) => (
          <option key={key} value={key}>
            {r.label}
          </option>
        ))}
      </Select>
      <Button type="submit" busy={grant.busy} disabled={!handle.trim()}>
        Add
      </Button>
    </form>
  );
}
