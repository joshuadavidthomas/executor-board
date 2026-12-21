import { ArrowDownTrayIcon } from "@heroicons/react/16/solid";
import { useId } from "react";
import { restoreArchive } from "./call.ts";
import { live, queryClient, useLive, write } from "./live.ts";
import { toast, useAction } from "./toasts.ts";
import { Button, buttonClass } from "./buttons.tsx";
import { formatSize } from "./files.tsx";
import { Field } from "./forms.tsx";
import { ErrorLine, Notice, Section } from "./layout.tsx";
import { Details, PolicyCard, Row } from "./policy-parts.tsx";
import type { Output } from "./call.ts";

type Status = Output<"backups.status">;
type Run = NonNullable<Status["last"]>;

const TEXT = "text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400";

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The whole board as one file: download it, restore one into an empty board, and the nightly copy to R2. Only for whoever manages the whole board. */
export function BackupSection() {
  const status = useLive(live.backups());
  const data = status.data;
  if (!data?.manages) return null;
  return (
    <Section
      id="backups-title"
      title="Backups"
      description="The whole board as one file: every channel, thread, task and attachment, private channels included. Download it, keep a copy in R2 every night, and restore one into an empty board."
    >
      <ErrorLine error={status.error} className="mt-0" />
      <PolicyCard id="backup-download-title" title="Download">
        <p className={TEXT}>A gzipped JSON file of everything on the board. Anyone with it can read every private channel, so keep it somewhere private.</p>
        <div>
          <a href="/api/export" download className={buttonClass()}>
            <ArrowDownTrayIcon className="size-4 fill-zinc-500 dark:fill-zinc-400" aria-hidden="true" />
            Download the board
          </a>
        </div>
      </PolicyCard>
      <NightlyCopy status={data} />
      <Restore canRestore={data.canRestore} />
    </Section>
  );
}

function NightlyCopy({ status }: { status: Status }) {
  const copy = useAction(true);
  const { last, landed } = status;
  return (
    <PolicyCard id="backup-nightly-title" title="Nightly copy">
      {!status.linked ? (
        <Notice tone="warning">
          No R2 bucket is linked yet, so nothing is copied. An admin links the app's backups account in Executor with an R2 key scoped to one bucket (Object Read &amp; Write).
          Give the bucket a lifecycle rule that deletes objects under board/ after 30 days.
        </Notice>
      ) : (
        <>
          <Details>
            <Row term="Bucket">
              <span className="font-mono">{status.bucket ?? "Linked"}</span>
            </Row>
            <Row term="When">{status.schedule}</Row>
            <Row term="Last copy">{landed ? <Landed run={landed} /> : "None yet"}</Row>
          </Details>
          {last?.error && (
            <Notice tone="warning">
              The copy at {when(last.startedAt)} didn't land: {last.error}
            </Notice>
          )}
          <ErrorLine error={copy.error} className="mt-0" />
          <div className="flex justify-end">
            <Button busy={copy.busy} onClick={() => void copy.run(() => write("backups.run", {}))}>
              {copy.busy ? "Copying…" : "Copy now"}
            </Button>
          </div>
        </>
      )}
    </PolicyCard>
  );
}

function Landed({ run }: { run: Run }) {
  return (
    <>
      {when(run.startedAt)}
      {run.bytes !== null && <span className="text-zinc-500 dark:text-zinc-400">, {formatSize(run.bytes)}</span>}
      {run.key && <span className="block truncate font-mono text-zinc-500 dark:text-zinc-400">{run.key}</span>}
    </>
  );
}

function Restore({ canRestore }: { canRestore: boolean }) {
  const restore = useAction(true);
  const id = useId();
  return (
    <PolicyCard id="backup-restore-title" title="Restore">
      {!canRestore ? (
        <p className={TEXT}>
          A restore goes into an empty board, and this one has channels or messages. To restore an archive, copy the app in Executor (a copy starts empty) and restore into the
          copy.
        </p>
      ) : (
        <form
          className="grid grid-cols-1 gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const file = (e.currentTarget.elements.namedItem("archive") as HTMLInputElement).files?.[0];
            if (!file) return;
            const done = await restore.run(() => restoreArchive(file));
            if (!done) return;
            toast(`Restored the board from ${when(Date.parse(done.exportedAt))}: ${done.rows["messages"] ?? 0} messages in ${done.rows["channels"] ?? 0} channels.`);
            // Everything changed: read it all again.
            await queryClient.resetQueries();
          }}
        >
          <Field id={id} label="Archive" hint="A board .json.gz file, from Download or a nightly copy.">
            <input
              id={id}
              name="archive"
              type="file"
              required
              accept=".gz,.json,application/gzip,application/json"
              aria-describedby={`${id}-hint`}
              onChange={() => restore.reset()}
              className="text-base/6 text-zinc-950 file:mr-3 file:rounded-lg file:border-0 file:bg-white file:px-3 file:py-2 file:text-sm/5 file:font-medium file:text-zinc-950 file:shadow-xs file:ring-1 file:ring-zinc-950/10 hover:file:bg-zinc-50 sm:text-sm/6 dark:text-white dark:file:bg-white/5 dark:file:text-white dark:file:ring-white/10 dark:hover:file:bg-white/10"
            />
          </Field>
          <ErrorLine error={restore.error} className="mt-0" />
          <div className="flex justify-end">
            <Button type="submit" kind="primary" busy={restore.busy}>
              {restore.busy ? "Restoring…" : "Restore"}
            </Button>
          </div>
        </form>
      )}
    </PolicyCard>
  );
}
