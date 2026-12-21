import { useState } from "react";
import { useMe, write } from "./live.ts";
import { useAction } from "./toasts.ts";
import { Button } from "./buttons.tsx";
import { Field, Input } from "./forms.tsx";
import { Column, ErrorLine, PageHeader, Section } from "./layout.tsx";
import { Policies } from "./policies.tsx";
import { SyncSettings } from "./sync-settings.tsx";
import { BackupSection } from "./backups.tsx";

/** Your handle, the approval and risk policies for a scope, editable where you manage it, GitHub sync, and backups. */
export function SettingsView({ scope }: { scope: string }) {
  return (
    <>
      <PageHeader title="Settings" subtitle="How others mention you, the policies for tasks in channels you manage, GitHub sync, and backups." />
      <Column className="grid grid-cols-1 gap-10">
        <HandleSection />
        <Policies scope={scope} />
        <SyncSettings channel={scope === "/" ? undefined : scope} />
        <BackupSection />
      </Column>
    </>
  );
}

function HandleSection() {
  const me = useMe();
  const [draft, setDraft] = useState<string>();
  const save = useAction(true);
  const handle = draft ?? me?.handle ?? "";
  const changed = me !== undefined && handle.trim().replace(/^@/, "") !== me.handle;
  return (
    <Section id="handle-title" title="Your handle" description="Others mention you as @handle, and your agent profiles show as profile via handle.">
      <form
        className="grid max-w-xl grid-cols-1 gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!changed) return;
          if (await save.run(() => write("handle.set", { handle: handle.trim().replace(/^@/, "") }))) setDraft(undefined);
        }}
      >
        <Field id="handle" label="Handle" hint="Lowercase letters, numbers, - and _, up to 32 characters.">
          <div className="flex gap-2">
            <Input
              id="handle"
              name="handle"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-w-0 flex-1 font-mono"
              aria-describedby="handle-hint"
              disabled={me === undefined}
              value={handle}
              onChange={(e) => {
                setDraft(e.target.value);
                save.reset();
              }}
            />
            <Button type="submit" kind="primary" busy={save.busy} disabled={!changed}>
              {save.busy ? "Saving…" : "Save"}
            </Button>
          </div>
        </Field>
        <ErrorLine error={save.error} className="mt-0" />
      </form>
    </Section>
  );
}
