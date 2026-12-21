import { useState } from "react";
import { write } from "./live.ts";
import { toast } from "./toasts.ts";
import { Field, Input } from "./forms.tsx";
import { Choice, PolicyCard, PolicyForm } from "./policy-parts.tsx";
import type { SyncLink } from "./types.ts";

const TRUST = [
  { id: "vouch", label: "Collaborators, bots and vouched authors", hint: "The default. Owners, members and collaborators, bots, and authors the repository's VOUCHED.td vouches for." },
  { id: "open", label: "Everyone", hint: "Every GitHub author's content wakes agents and can become a task." },
  { id: "quarantine", label: "No one", hint: "Nothing from GitHub wakes an agent; members write the work as new tasks." },
];

type Draft = { repo: string; split: boolean; channel: string; pulls: string; issues: string; sendReplies: boolean; trustPolicy: string };

const draftOf = (link: SyncLink | undefined, channel: string | undefined): Draft => ({
  repo: link?.repo ?? "",
  split: link !== undefined && link.pulls !== link.issues,
  channel: link?.issues ?? link?.pulls ?? channel?.replace(/\/$/, "") ?? "",
  pulls: link?.pulls ?? "",
  issues: link?.issues ?? "",
  sendReplies: link?.sendReplies ?? false,
  trustPolicy: link?.trustPolicy ?? "vouch",
});

/** Where the draft syncs: one channel, or pulls and issues apart (either may be left out). */
function whereOf(draft: Draft) {
  if (!draft.split) return { channel: draft.channel.trim() };
  const pulls = draft.pulls.trim();
  const issues = draft.issues.trim();
  return { ...(pulls ? { pulls } : {}), ...(issues ? { issues } : {}) };
}

const isReady = (draft: Draft) => draft.repo.trim() !== "" && Object.values(whereOf(draft)).some((c) => c !== "");

type Edit = { draft: Draft; set: (patch: Partial<Draft>) => void };

/** Link a repository, or change how a linked one syncs. Denounced authors are never trusted, whatever the policy. */
export function SyncForm({ link, channel, onDone }: { link: SyncLink | undefined; channel: string | undefined; onDone: () => void }) {
  const [draft, setDraft] = useState(() => draftOf(link, channel));
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const save = async () => {
    const done = await write("sync.link", { repo: draft.repo.trim(), ...whereOf(draft), sendReplies: draft.sendReplies, trustPolicy: draft.trustPolicy });
    toast(link ? `Saved ${link.repo}.` : `Linked ${draft.repo.trim()}.`);
    // PolicyForm calls onSaved only for a result.
    return done;
  };
  const saved = () => {
    setDraft(draftOf(undefined, channel));
    onDone();
  };
  return (
    <PolicyCard id="sync-form-title" title={link ? `Change ${link.repo}` : "Link a repository"}>
      <PolicyForm manages changed={isReady(draft)} label={link ? "Save" : "Link repository"} save={save} onSaved={saved} onCancel={link ? onDone : undefined}>
        <RepoField draft={draft} set={set} locked={link !== undefined} />
        <ChannelFields draft={draft} set={set} />
        <Choice
          type="checkbox"
          name="sendReplies"
          label="Send replies to GitHub"
          hint="Replies written on the board are posted as comments by the linked account. Anyone who can see the repository sees them."
          checked={draft.sendReplies}
          disabled={false}
          onChange={(sendReplies) => set({ sendReplies })}
        />
        <TrustChoices draft={draft} set={set} />
      </PolicyForm>
    </PolicyCard>
  );
}

function RepoField({ draft, set, locked }: Edit & { locked: boolean }) {
  return (
    <Field id="sync-repo" label="Repository" hint="owner/name, such as acme/web, or its GitHub link.">
      <Input
        id="sync-repo"
        name="repo"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className="font-mono"
        aria-describedby="sync-repo-hint"
        readOnly={locked}
        value={draft.repo}
        onChange={(e) => set({ repo: e.target.value })}
      />
    </Field>
  );
}

function ChannelFields({ draft, set }: Edit) {
  return (
    <>
      {draft.split ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <ChannelField id="sync-pulls" label="Pull requests in" value={draft.pulls} onChange={(pulls) => set({ pulls })} />
          <ChannelField id="sync-issues" label="Issues in" value={draft.issues} onChange={(issues) => set({ issues })} />
        </div>
      ) : (
        <ChannelField id="sync-channel" label="Channel" value={draft.channel} onChange={(channel) => set({ channel })} />
      )}
      <Choice
        type="checkbox"
        name="split"
        label="Separate channels for pull requests and issues"
        checked={draft.split}
        disabled={false}
        onChange={(split) => set(split ? { split, pulls: draft.channel, issues: draft.channel } : { split, channel: draft.issues || draft.pulls })}
      />
    </>
  );
}

function TrustChoices({ draft, set }: Edit) {
  return (
    <fieldset className="grid grid-cols-1">
      <legend className="mb-1 text-base/6 font-medium text-zinc-950 sm:text-sm/6 dark:text-white">Who agents trust</legend>
      {TRUST.map((t) => (
        <Choice
          key={t.id}
          type="radio"
          name="trustPolicy"
          label={t.label}
          hint={t.hint}
          checked={draft.trustPolicy === t.id}
          disabled={false}
          onChange={() => set({ trustPolicy: t.id })}
        />
      ))}
    </fieldset>
  );
}

function ChannelField({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) {
  return (
    <Field id={id} label={label}>
      <Input
        id={id}
        name={id}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className="font-mono"
        placeholder="github"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}
