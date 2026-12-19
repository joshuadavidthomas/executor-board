import { ArrowDownTrayIcon, DocumentIcon, XMarkIcon } from "@heroicons/react/16/solid";
import { useEffect, useState } from "react";
import { fileUrl, toast, type FileRef } from "./api.js";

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
    <div className="mt-2 grid gap-2">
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
            <li key={f.id}>
              <FileChip file={f} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ImageFile({ file }: { file: FileRef }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let live = true;
    fileUrl(file).then((u) => live && setUrl(u), () => {});
    return () => {
      live = false;
    };
  }, [file.id]);
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={`${file.name} · ${formatSize(file.size)}`}
      className="block overflow-hidden rounded-lg bg-zinc-950/5 ring-1 ring-zinc-950/10"
    >
      {url ? (
        <img src={url} alt={file.name} className="max-h-64 max-w-full object-contain sm:max-w-sm" />
      ) : (
        <span className="block h-32 w-48 animate-pulse" aria-label={`Loading ${file.name}`} />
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
      className="inline-flex max-w-full items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-left text-sm/5 ring-1 ring-zinc-950/10 hover:bg-zinc-50 disabled:opacity-60"
    >
      <DocumentIcon className="size-4 shrink-0 fill-zinc-400" />
      <span className="min-w-0 truncate font-medium text-zinc-950">{file.name}</span>
      <span className="shrink-0 text-zinc-500 tabular-nums">{formatSize(file.size)}</span>
      <ArrowDownTrayIcon className="size-4 shrink-0 fill-zinc-400" />
    </button>
  );
}

/** Files chosen in a composer, before they are sent. */
export function PendingFiles({ files, onRemove }: { files: File[]; onRemove: (index: number) => void }) {
  if (files.length === 0) return null;
  return (
    <ul role="list" className="flex flex-wrap gap-2 px-3.5 pb-2">
      {files.map((f, i) => (
        <li key={`${f.name}-${i}`} className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-zinc-50 py-1 pr-1 pl-2.5 text-sm/5 ring-1 ring-zinc-950/10">
          <span className="min-w-0 truncate">{f.name}</span>
          <span className="shrink-0 text-zinc-500 tabular-nums">{formatSize(f.size)}</span>
          <button
            type="button"
            onClick={() => onRemove(i)}
            aria-label={`Remove ${f.name}`}
            className="relative grid size-6 place-items-center rounded-md text-zinc-500 hover:bg-zinc-950/5 hover:text-zinc-950"
          >
            <span className="absolute top-1/2 left-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden" aria-hidden="true" />
            <XMarkIcon className="size-4 fill-current" />
          </button>
        </li>
      ))}
    </ul>
  );
}
