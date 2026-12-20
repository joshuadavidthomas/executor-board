import { ArrowTopRightOnSquareIcon } from "@heroicons/react/16/solid";
import { useState, type ReactNode } from "react";
import { live, useLive, write } from "./live.ts";
import { toast, useAction } from "./toasts.ts";
import { Button, TouchTarget } from "./buttons.tsx";
import { ConfirmDialog } from "./dialog.tsx";
import { ago } from "./format.tsx";
import { ErrorLine, Notice, Section } from "./layout.tsx";
import { PolicyCard } from "./policy-parts.tsx";
import { SyncForm } from "./sync-form.tsx";
import type { SyncLink } from "./types.ts";

/** Repositories synced into the board: link one, change how it syncs, or unlink it. */
export function SyncSettings({ channel }: { channel: string | undefined }) {
  const status = useLive(live.sync());
  const [editing, setEditing] = useState<SyncLink>();
  const data = status.data;
  return (
    <Section
      id="github-title"
      title="GitHub sync"
      description="Issues and pull requests from a repository arrive in a channel as threads, with comments and reviews as replies. Linking takes the sync permission in each channel it names."
    >
      <ErrorLine error={status.error} className="mt-0" />
      {data && !data.githubLinked && (
        <Notice tone="warning">
          No GitHub account is linked yet, so no repository can be linked. An admin links the app's github account in Executor, with a token that can read and
          write the repository's issues, pull requests and webhooks.
        </Notice>
      )}
      {data?.links.map((link) => (
        <LinkCard key={link.repo} link={link} onEdit={() => setEditing(link)} />
      ))}
      {data?.githubLinked && (
        <SyncForm key={editing?.repo ?? `new ${channel ?? ""}`} link={editing} channel={channel} onDone={() => setEditing(undefined)} />
      )}
    </Section>
  );
}

const POLICIES: Record<string, string> = {
  vouch: "Collaborators, bots and vouched authors",
  open: "Everyone",
  quarantine: "No one",
};

/** One linked repository: where it syncs, how, its webhook and its Vouch list. */
function LinkCard({ link, onEdit }: { link: SyncLink; onEdit: () => void }) {
  const [unlinking, setUnlinking] = useState(false);
  const where = link.pulls === link.issues ? `#${link.issues}` : [link.pulls && `pull requests in #${link.pulls}`, link.issues && `issues in #${link.issues}`].filter(Boolean).join(", ");
  return (
    <PolicyCard id={`sync-${link.repo}`} title={link.repo}>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-base/6 sm:grid-cols-[auto_1fr] sm:text-sm/6">
        <Row term="Syncs into">{where}</Row>
        <Row term="Replies">{link.sendReplies ? "Sent to GitHub as comments" : "Kept on the board"}</Row>
        <Row term="Trusted">{POLICIES[link.trustPolicy] ?? link.trustPolicy}</Row>
        <Row term="Webhook">{link.webhook.registered ? "Registered" : (link.webhook.error ?? "Registering…")}</Row>
        <Row term="Vouch list">
          <VouchSummary vouch={link.vouch} />
        </Row>
      </dl>
      {!link.webhook.registered && link.webhook.error && (
        <Notice tone="warning">GitHub activity doesn't reach the board until the webhook registers. The board tries again every hour.</Notice>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <a
          href={`https://github.com/${link.repo}`}
          target="_blank"
          rel="noreferrer"
          className="relative mr-auto inline-flex items-center gap-1 text-base/6 text-zinc-500 hover:text-zinc-950 sm:text-sm/6 dark:text-zinc-400 dark:hover:text-white"
        >
          <TouchTarget />
          On GitHub
          <ArrowTopRightOnSquareIcon className="size-3.5 fill-zinc-400 dark:fill-zinc-500" aria-hidden="true" />
        </a>
        <Button kind="ghost" onClick={onEdit}>
          Change
        </Button>
        <Button kind="danger" onClick={() => setUnlinking(true)}>
          Unlink
        </Button>
      </div>
      <UnlinkDialog repo={link.repo} open={unlinking} onClose={() => setUnlinking(false)} />
    </PolicyCard>
  );
}

function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-zinc-500 dark:text-zinc-400">{term}</dt>
      <dd className="min-w-0 text-zinc-950 dark:text-white">{children}</dd>
    </div>
  );
}

function VouchSummary({ vouch }: { vouch: SyncLink["vouch"] }) {
  if (vouch.error) return <>Couldn't read it: {vouch.error}</>;
  if (!vouch.checkedAt) return <>Reading…</>;
  if (!vouch.path) return <>None in the repository, so trust goes by GitHub's author association</>;
  const read = vouch.fetchedAt ? `, read ${readAgo(vouch.fetchedAt)}` : "";
  return (
    <>
      <span className="font-mono">{vouch.path}</span>: {vouch.vouched} vouched, {vouch.denounced} denounced{read}
    </>
  );
}

/** "2m" reads as "2m ago", a date as "on Dec 3", and "just now" as it is. */
function readAgo(iso: string): string {
  const when = ago(iso);
  return /^\d+[mhd]$/.test(when) ? `${when} ago` : when === "just now" ? when : `on ${when}`;
}

function UnlinkDialog({ repo, open, onClose }: { repo: string; open: boolean; onClose: () => void }) {
  const unlink = useAction(true);
  return (
    <ConfirmDialog
      open={open}
      title={`Unlink ${repo}?`}
      confirmLabel="Unlink"
      busyLabel="Unlinking…"
      busy={unlink.busy}
      error={unlink.error}
      onClose={() => {
        unlink.reset();
        onClose();
      }}
      onConfirm={async () => {
        if (!(await unlink.run(() => write("sync.unlink", { repo })))) return;
        onClose();
        toast(`Unlinked ${repo}.`);
      }}
    >
      <p>Its threads stay on the board, replies waiting to go to GitHub are dropped, and the board removes its webhook at GitHub.</p>
    </ConfirmDialog>
  );
}
