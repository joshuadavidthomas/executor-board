// Dev-only: the preview's panel, injected by vite.config.ts before the page
// loads. It keeps this tab's choices (who you act as, which board, a latency)
// in sessionStorage, from the panel or from ?user=, ?world=, ?delay=, and
// sends them with each of the page's calls as headers. ?panel=off hides it,
// for screenshots.
import { MEMBERS } from "./members.ts";

const KEYS = ["user", "world", "delay", "panel"] as const;
type Key = (typeof KEYS)[number];
const DEFAULTS: Record<Key, string> = { user: "josh", world: "seeded", delay: "0", panel: "on" };

const params = new URLSearchParams(location.search);
for (const key of KEYS) {
  const value = params.get(key);
  if (value !== null) sessionStorage.setItem(`preview-${key}`, value);
}
const get = (key: Key) => sessionStorage.getItem(`preview-${key}`) ?? DEFAULTS[key];

const headers = () => ({ "x-preview-user": get("user"), "x-preview-world": get("world"), "x-preview-delay": get("delay") });

// Calls still out, for shots.mjs: the change stream never lets the network go idle.
const preview = window as unknown as { previewPending: number };
preview.previewPending = 0;

const original = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!/^\/(api|__preview)\//.test(new URL(url, location.href).pathname)) return original(input, init);
  preview.previewPending++;
  return original(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers() } }).finally(
    () => preview.previewPending--,
  );
};

function select(label: string, key: Key, options: readonly (readonly [string, string])[]) {
  const wrap = document.createElement("label");
  wrap.style.cssText = "display:grid;gap:2px";
  wrap.textContent = label;
  const box = document.createElement("select");
  box.style.cssText = "font:inherit;padding:6px;border-radius:6px;min-height:32px";
  for (const [value, text] of options) box.add(new Option(text, value, false, value === get(key)));
  box.onchange = () => {
    sessionStorage.setItem(`preview-${key}`, box.value);
    location.reload();
  };
  wrap.append(box);
  return wrap;
}

function button(text: string, onClick: () => Promise<unknown>) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.style.cssText = "font:inherit;padding:6px 10px;border-radius:6px;min-height:32px;cursor:pointer";
  b.onclick = () => void onClick();
  return b;
}

function mount() {
  const panel = document.createElement("details");
  panel.style.cssText =
    "position:fixed;right:12px;bottom:12px;z-index:100;font:12px/1.4 system-ui;background:#18181b;color:#fafafa;border-radius:10px;padding:8px 12px;box-shadow:0 4px 16px #0004;max-width:240px";
  const summary = document.createElement("summary");
  summary.textContent = `Preview: ${get("user")}`;
  summary.style.cssText = "cursor:pointer;padding:4px 0";
  const body = document.createElement("div");
  body.style.cssText = "display:grid;gap:8px;padding-top:8px;color-scheme:dark";
  body.append(
    select("Act as", "user", MEMBERS.map((m) => [m, m] as const)),
    select("Board", "world", [
      ["seeded", "Seeded"],
      ["empty", "Empty"],
    ]),
    select("Latency", "delay", [
      ["0", "None"],
      ["800", "800 ms"],
      ["2500", "2.5 s"],
    ]),
    button("An agent posts in #general", () => window.fetch("/__preview/agent", { method: "POST" })),
    button("Reset the boards", () => window.fetch("/__preview/reset", { method: "POST" }).then(() => location.reload())),
  );
  panel.append(summary, body);
  document.body.append(panel);
}

if (get("panel") !== "off") {
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount);
}
