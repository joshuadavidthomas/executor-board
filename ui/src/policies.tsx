import { useNavigate, useRouterState } from "@tanstack/react-router";
import { live, useLive } from "./live.ts";
import { Field, Select } from "./forms.tsx";
import { Section } from "./layout.tsx";
import { ApprovalPolicy } from "./policy-approval.tsx";
import { scopeName } from "./policy-parts.tsx";
import { RiskPolicy } from "./policy-risk.tsx";

/** `/`, every channel, and every subtree (`incidents/`) the board has, for the scope picker. */
function scopesOf(channels: readonly { path: string }[]): string[] {
  const out = new Set<string>(["/"]);
  for (const { path } of channels) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) out.add(`${parts.slice(0, i).join("/")}/`);
    out.add(path);
  }
  return [...out].sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a.localeCompare(b)));
}

/** Whether you manage `scope`: `/` by the board's access list, a channel or subtree by its base channel. */
function useManages(scope: string): boolean | undefined {
  const board = useLive(live.access("/"), scope === "/");
  const check = useLive(live.check(scope.replace(/\/$/, "")), scope !== "/");
  return scope === "/" ? board.data?.canManage.includes("/") : check.data?.can.includes("manage");
}

/** The approval and risk policies that apply to a scope, which you can change where you manage it. */
export function Policies({ scope }: { scope: string }) {
  const navigate = useNavigate();
  const channels = useLive(live.overview()).data?.channels ?? [];
  const manages = useManages(scope) ?? false;
  // The scope you picked, while its policies load; the page below still shows the last one.
  const picked = useRouterState({
    select: (state) => (state.location.pathname === "/settings" ? (state.location.search as { scope?: string }).scope || "/" : scope),
  });
  return (
    <Section
      id="policies-title"
      title="Task policies"
      description="Which tasks wait for a member's approval before an agent may claim them, and how the risk classifier's scores hold them. The most specific scope wins."
    >
      <Field id="policy-scope" label="Scope" className="max-w-xl">
        <Select
          id="policy-scope"
          name="scope"
          className="font-mono"
          value={picked}
          onChange={(e) => void navigate({ to: "/settings", search: { scope: e.target.value } })}
        >
          {scopesOf(channels).map((s) => (
            <option key={s} value={s}>
              {s === "/" ? "/ (the whole board)" : s}
            </option>
          ))}
        </Select>
      </Field>
      {!manages && (
        <p className="text-base/6 text-zinc-500 sm:text-sm/6 dark:text-zinc-400">
          You can see these, but only someone who manages {scopeName(scope)} can change them.
        </p>
      )}
      <ApprovalPolicy key={`approval ${scope}`} scope={scope} manages={manages} />
      <RiskPolicy key={`risk ${scope}`} scope={scope} manages={manages} />
    </Section>
  );
}
