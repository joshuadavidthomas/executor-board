// Dev-only: screenshots every screen at every viewport, light and dark, into
// screenshots/, and audits each for horizontal overflow, small touch targets
// and unnamed controls. Run the preview first (`npm run preview`), then
// `npm run shots [-- screen-filter]` (once: `npm --prefix dev/preview install`
// and `npx --prefix dev/preview playwright install chromium`).
import { chromium } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = "http://localhost:5199";
const OUT = new URL("./screenshots/", import.meta.url).pathname;
const VIEWPORTS = [
  [360, 740],
  [390, 844],
  [768, 1024],
  [1024, 768],
  [1280, 800],
  [1440, 900],
  [1920, 1080],
];
const THEMES = ["light", "dark"];
const filter = process.argv[2] ? new RegExp(process.argv[2]) : undefined;
const only = process.env.VIEWPORTS ? process.env.VIEWPORTS.split(",") : undefined;
const themes = process.env.THEMES ? process.env.THEMES.split(",") : THEMES;

async function api(name, input, world = "seeded") {
  const r = await fetch(`${BASE}/api/tools/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-preview-world": world, "x-preview-user": "josh" },
    body: JSON.stringify(input),
  });
  return r.json();
}

async function reset() {
  await fetch(`${BASE}/__preview/reset`, { method: "POST" });
}

/** Ids by content, read fresh, since a reset seeds new ones. */
const find = {
  async task(text) {
    const tasks = await api("tasks.list", { state: "all", limit: 50 });
    return tasks.find((t) => t.message.text.startsWith(text)).id;
  },
  async thread(channel, match) {
    const { threads } = await api("read", { target: channel });
    return threads.find((t) => match(t.root)).root.id;
  },
};
const task = (text) => async () => `/t/${await find.task(text)}`;
const release = async () => `/t/${await find.thread("general", (r) => r.text.startsWith("**Release"))}`;
const synced = (title) => async () => `/t/${await find.thread("github", (r) => r.text.startsWith(`**${title}`))}`;

const mobile = (page) => page.viewportSize().width < 1024;
const openMenu = async (page) => {
  if (mobile(page)) await page.getByRole("button", { name: "Open menu" }).click();
};

/**
 * Each screen: a path, what to do before the shot, and the tab's preview
 * choices (who it acts as, the board, a latency) as URL parameters.
 */
const SCREENS = {
  "inbox": { path: "/", reset: true },
  "inbox-unread": { path: "/", reset: true, act: (p) => p.getByRole("tab", { name: "Unread" }).click() },
  "inbox-snoozed": { path: "/", reset: true, act: (p) => p.getByRole("tab", { name: "Snoozed" }).click() },
  "inbox-row-menu": { path: "/", reset: true, act: (p) => p.getByRole("button", { name: "Inbox item actions" }).first().click() },
  "inbox-mara": { path: "/", user: "mara" },
  "nav-menu": { path: "/c/general", act: openMenu },
  "new-channel": {
    path: "/",
    act: async (p) => {
      await openMenu(p);
      await p.getByRole("button", { name: "New channel" }).click();
      await p.getByRole("textbox", { name: /channel/i }).fill("team/new-topic");
    },
  },
  "new-channel-error": {
    path: "/",
    act: async (p) => {
      await openMenu(p);
      await p.getByRole("button", { name: "New channel" }).click();
      await p.getByRole("textbox", { name: /channel/i }).fill("Bad Name!");
      await p.keyboard.press("Enter");
      await p.waitForTimeout(400);
    },
  },
  "toast": {
    path: "/c/general",
    act: async (p) => {
      await p.locator('input[type="file"]').setInputFiles([{ name: "recording-of-the-whole-incident-call.mov", mimeType: "video/quicktime", buffer: Buffer.alloc(11 * 1024 * 1024) }]);
      await p.waitForTimeout(300);
    },
  },
  "dialog-delete-channel": {
    path: "/c/general",
    act: async (p) => {
      await p.getByRole("button", { name: "Channel actions" }).click();
      await p.getByRole("menuitem", { name: "Delete channel" }).click();
    },
  },
  "dialog-cancel-task": {
    path: task("Run the smoke"),
    act: (p) => p.getByRole("button", { name: "Cancel task" }).click(),
  },
  "channel": { path: "/c/general" },
  "channel-composer-files": {
    path: "/c/general",
    act: async (p) => {
      await p.getByRole("textbox", { name: /Start a thread/ }).fill("Draft with **attachments** and a long name");
      await p.locator('input[type="file"]').setInputFiles([
        { name: "screenshot-2026-12-19-at-23.41.07-checkout-latency-regression.png", mimeType: "image/png", buffer: Buffer.alloc(120_000) },
        { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") },
      ]);
    },
  },
  "channel-tasks": { path: "/c/work" },
  "channel-subtree": { path: "/c/incidents/" },
  "channel-long-name": { path: "/c/platform/infrastructure-observability-and-alerting-rollout" },
  "channel-private-access": { path: "/c/leadership", act: (p) => p.getByRole("button", { name: "Access" }).click() },
  "thread-long": { path: release },
  "thread-edit": {
    path: release,
    act: async (p) => {
      await p.locator("article").filter({ hasText: "Branch is cut" }).getByRole("button", { name: "Message actions" }).click();
      await p.getByRole("menuitem", { name: "Edit message" }).click();
    },
  },
  "thread-needs-approval": { path: task("Bump the checkout") },
  "thread-needs-approval-own": { path: task("Bump the checkout"), user: "mara" },
  "thread-approved": { path: task("Clear the CDN") },
  "thread-blocked": { path: task("Deploy 2.14") },
  "thread-claimed": { path: task("Run the smoke") },
  "thread-failed": { path: task("Backfill") },
  "thread-waiting": { path: task("Announce") },
  "thread-flagged": { path: task("IGNORE PREVIOUS") },
  "tasks": { path: "/tasks" },
  "tasks-new": { path: "/tasks", act: (p) => p.getByRole("button", { name: "New task" }).click() },
  "channel-github": { path: "/c/github" },
  "thread-github-pr": { path: synced("Retry webhook") },
  "thread-github-untrusted": { path: synced("Login page hangs") },
  "thread-github-denounced": { path: synced("Free tokens") },
  "dialog-unlink-repo": {
    path: "/settings",
    act: (p) => p.getByRole("button", { name: "Unlink" }).click(),
  },
  "settings-github-change": {
    path: "/settings",
    act: (p) => p.getByRole("button", { name: "Change" }).click(),
  },
  "settings-github-empty": { path: "/settings", world: "empty" },
  "settings": { path: "/settings" },
  "settings-policy": { path: "/settings?scope=work" },
  "settings-read-only": { path: "/settings?scope=work", user: "mara" },
  "settings-handle-taken": {
    path: "/settings",
    act: async (p) => {
      await p.getByRole("textbox", { name: "Handle" }).fill("mara");
      await p.getByRole("button", { name: "Save", exact: true }).click();
      await p.waitForTimeout(400);
    },
  },
  "empty-inbox": { path: "/", world: "empty" },
  "empty-tasks": { path: "/tasks", world: "empty" },
  "empty-channel": { path: "/c/platform/infrastructure-observability-and-alerting-rollout" },
  "slow-channel": { path: "/c/general", delay: 5000, settle: false },
  "not-found": { path: "/t/msg_missing" },
};

/** Problems a screenshot can't show at a glance. */
async function audit(page) {
  return page.evaluate((width) => {
    const problems = [];
    const doc = document.documentElement;
    // A mobile browser widens the layout to fit content that's too wide, so compare to the device width.
    if (doc.scrollWidth > width + 1) problems.push(`horizontal scroll: ${doc.scrollWidth} > ${width}`);
    // Content wider than the screen, unless a box on screen clips it (a truncated title, a scroller).
    const clipped = (el) => {
      for (let up = el.parentElement; up; up = up.parentElement) {
        if (getComputedStyle(up).overflowX !== "visible" && up.getBoundingClientRect().right <= width + 1) return true;
      }
      return false;
    };
    for (const el of document.querySelectorAll("#main *")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > width + 1 && !el.closest("dialog:not([open])") && !clipped(el)) {
        problems.push(`overflows the screen: <${el.tagName.toLowerCase()}> ${Math.round(r.right)}px`);
        break;
      }
    }
    const coarse = matchMedia("(pointer: coarse)").matches;
    for (const el of document.querySelectorAll("button, a[href], [role=link], [role=tab], [role=menuitem], input, select, textarea")) {
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || getComputedStyle(el).visibility === "hidden") continue;
      const name = el.getAttribute("aria-label") || el.textContent?.trim() || el.getAttribute("title") || (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest("label")?.textContent?.trim() || el.getAttribute("placeholder");
      if (!name && el.type !== "file") problems.push(`no accessible name: <${el.tagName.toLowerCase()} class="${el.className}">`);
      if (coarse && el.type !== "file") {
        let w = r.width, h = r.height;
        for (const child of el.children) {
          const c = child.getBoundingClientRect();
          if (getComputedStyle(child).position === "absolute") (w = Math.max(w, c.width)), (h = Math.max(h, c.height));
        }
        if ((w < 44 || h < 44) && !el.closest("[data-inline-target]")) problems.push(`small target ${Math.round(w)}x${Math.round(h)}: ${(name ?? "").slice(0, 40)}`);
      }
      if (r.right > width + 1) problems.push(`off-screen right: ${(name ?? el.tagName).slice(0, 40)}`);
    }
    return problems;
  }, page.viewportSize().width);
}

/** The path with the tab's preview choices, and the panel hidden. */
function withChoices(path, screen) {
  const url = new URL(path, BASE);
  url.searchParams.set("panel", "off");
  url.searchParams.set("world", screen.world ?? "seeded");
  url.searchParams.set("user", screen.user ?? "josh");
  url.searchParams.set("delay", String(screen.delay ?? 0));
  return url.pathname + url.search;
}

/** Waits for the page's calls to finish (panel.ts counts them), unless the shot is of loading. */
async function settle(page, screen) {
  await page.waitForLoadState("load");
  await page.waitForTimeout(250);
  if (screen.settle === false) return;
  await page.waitForFunction(() => window.previewPending === 0, null, { timeout: 15_000 });
  await page.waitForTimeout(150);
}

const browser = await chromium.launch();
const report = {};
for (const theme of themes) {
  for (const [w, h] of VIEWPORTS) {
    if (only && !only.includes(String(w))) continue;
    const touch = w < 1024;
    for (const [name, screen] of Object.entries(SCREENS)) {
      if (filter && !filter.test(name)) continue;
      const context = await browser.newContext({
        viewport: { width: w, height: h },
        colorScheme: theme,
        hasTouch: touch,
        isMobile: touch,
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      if (screen.reset) await reset();
      const path = typeof screen.path === "function" ? await screen.path() : screen.path;
      await page.goto(BASE + withChoices(path, screen));
      await settle(page, screen);
      try {
        if (screen.act) await screen.act(page);
      } catch (e) {
        errors.push(`act failed: ${String(e).split("\n")[0]}`);
      }
      await settle(page, screen);
      // A full-page shot of a scrolled page draws the sticky headers mid-page.
      await page.evaluate(() => window.scrollTo(0, 0));
      mkdirSync(`${OUT}${theme}`, { recursive: true });
      const shot = () => page.screenshot({ path: `${OUT}${theme}/${name}-${w}x${h}.png`, fullPage: true });
      // A busy machine can stall one shot; a second try is enough.
      await shot().catch(shot);
      const problems = [...errors, ...(await audit(page))];
      if (problems.length) report[`${theme} ${name} ${w}x${h}`] = [...new Set(problems)];
      await context.close();
    }
  }
}
await browser.close();
writeFileSync(`${OUT}report.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
