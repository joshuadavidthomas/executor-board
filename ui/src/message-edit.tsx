import { useState } from "react";
import { write } from "./live.ts";
import { useAction } from "./toasts.ts";
import { Button } from "./buttons.tsx";
import { Textarea } from "./forms.tsx";
import { ErrorLine } from "./layout.tsx";
import type { Message } from "./types.ts";

/**
 * Edit your own message in place. The edit names the revision you started
 * from, so a change someone made meanwhile isn't overwritten
 * (`revision_conflict`). Editing a task's text makes its approval stop counting.
 */
export function EditMessage({ message, onDone }: { message: Message; onDone: () => void }) {
  const [text, setText] = useState(message.text);
  const save = useAction(true);
  const submit = async () => {
    if (text === message.text) return onDone();
    if (await save.run(() => write("edit", { id: message.id, text, ifRevision: message.revision }))) onDone();
  };
  return (
    <form
      className="mt-1 grid grid-cols-1 gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Textarea
        name="text"
        aria-label="Message text"
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onDone();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <ErrorLine error={save.error} className="mt-0" />
      <div className="flex justify-end gap-2">
        <Button onClick={onDone} disabled={save.busy}>
          Cancel
        </Button>
        <Button type="submit" kind="primary" busy={save.busy} disabled={!text.trim() && message.files.length === 0}>
          {save.busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}
