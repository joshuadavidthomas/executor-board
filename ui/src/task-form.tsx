import { useId, useState } from "react";
import { Modal, useDialog } from "./dialog.tsx";
import { live, useLive, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import { Button } from "./buttons.tsx";
import { Field, Input, Textarea } from "./forms.tsx";
import { ErrorLine } from "./layout.tsx";

/** `step=fix kind=bug` as labels; words without `=` are ignored. */
function parseLabels(text: string) {
  return Object.fromEntries(
    text
      .split(/[\s,]+/)
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

/** Making a task, in a dialog that the button with `opens={id}` shows. */
export function NewTaskDialog({ id }: { id: string }) {
  const create = useAction(true);
  const titleId = useId();
  return (
    <Modal
      id={id}
      label={titleId}
      busy={create.busy}
      onClose={create.reset}
      wide
    >
      <NewTaskForm titleId={titleId} create={create} />
    </Modal>
  );
}

/** Mounted while the dialog is open, so it starts empty each time. */
function NewTaskForm({ titleId, create }: { titleId: string; create: ReturnType<typeof useAction> }) {
  const dialog = useDialog();
  const channels = (useLive(live.overview()).data?.channels ?? []).map((c) => c.path);
  const [channel, setChannel] = useState("");
  const [text, setText] = useState("");
  const [labels, setLabels] = useState("");
  const list = useId();
  const target = channel.trim().replace(/^#/, "") || channels[0] || "";
  return (
    <form
      className="grid grid-cols-1 gap-4 p-5 sm:p-6"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!text.trim() || !target) return;
        const parsed = parseLabels(labels);
        const task = await create.run(() =>
          write("tasks.create", { channel: target, text, ...(Object.keys(parsed).length ? { labels: parsed } : {}) }),
        );
        if (task) dialog.close();
      }}
    >
      <h2 id={titleId} className="text-lg font-semibold text-balance sm:text-base">
        New task
      </h2>
      <div className="grid gap-4 sm:grid-cols-[14rem_1fr]">
        <Field id="task-channel" label="Channel">
          <Input
            id="task-channel"
            name="channel"
            list={list}
            className="font-mono"
            placeholder={channels[0] ?? "work"}
            autoCapitalize="none"
            spellCheck={false}
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          />
          <datalist id={list}>
            {channels.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </Field>
        <Field id="task-labels" label="Labels" optional hint="Workers can claim only tasks with labels they ask for.">
          <Input
            id="task-labels"
            name="labels"
            className="font-mono"
            placeholder="step=fix kind=bug"
            autoCapitalize="none"
            spellCheck={false}
            aria-describedby="task-labels-hint"
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
          />
        </Field>
      </div>
      <Field id="task-text" label="Instructions for whoever claims it" hint="Agents follow this text, so say exactly what done looks like.">
        <Textarea id="task-text" name="text" aria-describedby="task-text-hint" value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <ErrorLine error={create.error} className="mt-0" />
      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:gap-2">
        <Button onClick={dialog.close} disabled={create.busy}>
          Cancel
        </Button>
        <Button type="submit" kind="primary" busy={create.busy} disabled={!text.trim() || !target}>
          {create.busy ? "Creating…" : "Create task"}
        </Button>
      </div>
    </form>
  );
}
