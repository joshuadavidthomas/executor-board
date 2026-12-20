import { PaperClipIcon } from "@heroicons/react/16/solid";
import { useRef, useState } from "react";
import { uploadFile } from "./file-transfer.ts";
import { attempt, toast } from "./toasts.ts";
import { Button, IconButton } from "./buttons.tsx";
import { cx } from "./cx.ts";
import { PendingFiles } from "./files.tsx";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** A textarea that submits with ⌘/Ctrl+Enter, with files attached first. */
export function Composer({
  name,
  placeholder,
  submitLabel,
  onSubmit,
  className,
}: {
  name: string;
  placeholder: string;
  submitLabel: string;
  onSubmit: (text: string, files: string[]) => Promise<boolean>;
  className?: string | undefined;
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState<"" | "uploading" | "sending">("");
  const picker = useRef<HTMLInputElement>(null);
  const submit = async () => {
    if ((!text.trim() && !files.length) || busy) return;
    let ids: string[] = [];
    if (files.length) {
      setBusy("uploading");
      const uploaded = await attempt(() => Promise.all(files.map(uploadFile)));
      if (!uploaded) {
        setBusy("");
        return;
      }
      ids = uploaded;
    }
    setBusy("sending");
    const ok = await onSubmit(text, ids);
    setBusy("");
    if (ok) {
      setText("");
      setFiles([]);
    }
  };
  const add = (list: FileList | null) => {
    const chosen = [...(list ?? [])];
    const tooBig = chosen.filter((f) => f.size > MAX_FILE_BYTES);
    if (tooBig.length) toast(`Files are limited to 10 MB, so these weren't added: ${tooBig.map((f) => f.name).join(", ")}.`);
    const fits = chosen.filter((f) => f.size <= MAX_FILE_BYTES);
    if (files.length + fits.length > 10) toast("A message holds at most 10 files.");
    setFiles((current) => [...current, ...fits].slice(0, 10));
  };
  return (
    <form
      aria-busy={busy !== "" || undefined}
      className={cx(
        "rounded-xl bg-white shadow-xs ring-1 ring-zinc-950/10 focus-within:ring-2 focus-within:ring-blue-500 dark:bg-white/5 dark:shadow-none dark:ring-white/10 dark:focus-within:ring-blue-500",
        className,
      )}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        name={name}
        aria-label={placeholder}
        className="block min-h-20 w-full resize-none rounded-t-xl bg-transparent px-3.5 py-3 text-base/6 text-zinc-950 placeholder:text-zinc-400 focus:outline-none sm:text-sm/6 dark:text-white dark:placeholder:text-zinc-500"
        placeholder={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            add(e.clipboardData.files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <PendingFiles files={files} onRemove={(i) => setFiles((current) => current.filter((_, j) => j !== i))} />
      <div className="flex items-center justify-between gap-3 p-2">
        <input
          ref={picker}
          type="file"
          name="files"
          aria-label="Attach files"
          multiple
          className="hidden"
          onChange={(e) => {
            add(e.target.files);
            e.target.value = "";
          }}
        />
        <IconButton icon={PaperClipIcon} label="Attach files" onClick={() => picker.current?.click()} />
        <p className="min-w-0 flex-1 truncate text-sm/5 text-zinc-500 dark:text-zinc-400">
          <span className="max-sm:hidden">Markdown, @handle to mention, ⌘↵ to send.</span>
          <span className="sm:hidden">Markdown and @mentions.</span>
        </p>
        <Button type="submit" kind="primary" busy={busy !== ""} disabled={!text.trim() && !files.length}>
          {busy === "uploading" ? "Uploading…" : busy === "sending" ? "Sending…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}
