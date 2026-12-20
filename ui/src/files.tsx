import { ArrowDownTrayIcon, DocumentIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { fileUrl } from "./file-transfer.ts";
import { toast } from "./toasts.ts";
import type { FileRef } from "./types.ts";
import { TouchTarget } from "./buttons.tsx";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const IMAGE = /^image\/(png|jpe?g|gif|webp|avif)$/;

/** A message's attachments: images inline, other files as download chips. */
export function Attachments({ files }: { files: readonly FileRef[] }) {
  if (files.length === 0) return null;
  const images = files.filter((f) => IMAGE.test(f.contentType));
  const others = files.filter((f) => !IMAGE.test(f.contentType));
  return (
    <div className="mt-2 grid grid-cols-1 gap-2">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((f) => (
            <ImageFile key={f.id} file={f} />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <ul role="list" className="flex flex-wrap gap-2">
          {others.map((f) => (
            <li key={f.id} className="max-w-full">
              <FileChip file={f} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ImageFile({ file }: { file: FileRef }) {
  // fileUrl keeps each file's blob URL, so a refetch after a change costs nothing.
  const { data: url } = useQuery({ queryKey: ["file-url", file.id], queryFn: () => fileUrl(file), staleTime: Infinity });
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={`${file.name} (${formatSize(file.size)})`}
      className="block max-w-full overflow-hidden rounded-[min(2vw,var(--radius-lg))] bg-zinc-950/5 ring-1 ring-zinc-950/10 dark:bg-white/5 dark:ring-white/10"
    >
      {url ? (
        <img src={url} alt={file.name} className="max-h-64 max-w-full object-contain sm:max-w-sm" />
      ) : (
        <span className="block h-32 w-48 max-w-full animate-pulse" role="img" aria-label={`Loading ${file.name}`} />
      )}
    </a>
  );
}

function FileChip({ file }: { file: FileRef }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const a = document.createElement("a");
          a.href = await fileUrl(file);
          a.download = file.name;
          a.click();
        } catch {
          toast(`Couldn't download ${file.name}.`);
        } finally {
          setBusy(false);
        }
      }}
      aria-label={`Download ${file.name}, ${formatSize(file.size)}`}
      aria-busy={busy || undefined}
      className="inline-flex max-w-full items-center gap-2 rounded-lg bg-white py-2.5 pr-2.5 pl-2 text-left text-base/6 ring-1 ring-zinc-950/10 hover:bg-zinc-50 disabled:opacity-60 sm:text-sm/5 sm:pointer-coarse:py-3 sm:pointer-fine:py-1.5 dark:bg-white/5 dark:ring-white/10 dark:hover:bg-white/10"
    >
      <DocumentIcon className="size-4 shrink-0 fill-zinc-400 dark:fill-zinc-500" />
      <span className="min-w-0 truncate font-medium text-zinc-950 dark:text-white">{file.name}</span>
      <span className="shrink-0 text-zinc-500 tabular-nums dark:text-zinc-400">{busy ? "Downloading…" : formatSize(file.size)}</span>
      <ArrowDownTrayIcon className="size-4 shrink-0 fill-zinc-400 dark:fill-zinc-500" />
    </button>
  );
}

/** Files chosen in a composer, before they are sent. */
export function PendingFiles({ files, onRemove }: { files: File[]; onRemove: (index: number) => void }) {
  if (files.length === 0) return null;
  return (
    <ul role="list" className="flex flex-wrap gap-2 px-3.5 pb-2" aria-label="Files to send">
      {files.map((f, i) => (
        <li
          key={`${f.name}-${i}`}
          className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg bg-zinc-50 py-1 pr-1 pl-2.5 text-base/6 ring-1 ring-zinc-950/10 sm:text-sm/5 dark:bg-white/5 dark:ring-white/10"
        >
          <span className="min-w-0 truncate text-zinc-950 dark:text-white">{f.name}</span>
          <span className="shrink-0 text-zinc-500 tabular-nums dark:text-zinc-400">{formatSize(f.size)}</span>
          <button
            type="button"
            onClick={() => onRemove(i)}
            aria-label={`Remove ${f.name}`}
            className="relative grid size-7 shrink-0 place-items-center rounded-md hover:bg-zinc-950/5 dark:hover:bg-white/10 [&_svg]:fill-zinc-500 hover:[&_svg]:fill-zinc-950 dark:hover:[&_svg]:fill-white"
          >
            <TouchTarget />
            <XMarkIcon className="size-4" />
          </button>
        </li>
      ))}
    </ul>
  );
}
