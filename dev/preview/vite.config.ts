// Dev-only preview of the page: Vite serves the real ui/ against the board's
// real app (backend.ts: index.ts under apps/testing, seeded with demo data),
// answering what Executor answers at the app's address:
//
//   POST /api/tools/<name>   the app's own route, as a person on the page
//   GET  /api/export, POST /api/import   downloading and restoring the board
//   GET  /_executor/changes  a `change` after every write, as Executor sends
//   GET  /_executor/session  who the page is signed in as
//
// A small panel (panel.ts, injected here, never imported by ui/) picks who
// you act as, the board (seeded or empty) and a latency, per tab, so two tabs
// can be two members watching each other's writes arrive. It also has an
// agent post, to see an agent's write arrive. The same choices work as URL
// parameters: ?user=mara, ?world=empty, ?delay=1500, and ?panel=off.
//
//   npm run preview           http://localhost:5199
import tailwindcss from "@tailwindcss/vite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type ViteDevServer } from "vite";
import type { World } from "./backend.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The tab's choices, sent by panel.ts as headers. */
const choice = (req: IncomingMessage, name: string, fallback: string) => String(req.headers[`x-preview-${name}`] ?? fallback);

async function bodyOf(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

function board(): Plugin {
  return {
    name: "board-preview",
    transformIndexHtml: (html) => html.replace("<head>", `<head><script type="module" src="/@fs${here("./panel.ts")}"></script>`),
    configureServer(server: ViteDevServer) {
      const worlds = new Map<string, Promise<World>>();
      const world = (name: string) => {
        if (!worlds.has(name)) {
          const made = server.ssrLoadModule(here("./backend.ts")).then((m) => m.makeWorld(name !== "empty") as Promise<World>);
          // A board that failed to start is made again on the next call.
          made.catch(() => worlds.delete(name));
          worlds.set(name, made);
        }
        return worlds.get(name)!;
      };
      const streams = new Set<ServerResponse>();
      const changed = () => streams.forEach((res) => res.write("event: change\ndata: {}\n\n"));
      const json = (res: ServerResponse, status: number, value: unknown) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(value));
      };

      server.middlewares.use(async (req, res, next) => {
        const path = new URL(req.url ?? "/", "http://preview").pathname;
        const user = choice(req, "user", "josh");
        if (path === "/_executor/changes") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          res.write(": connected\n\n");
          streams.add(res);
          req.on("close", () => streams.delete(res));
          return;
        }
        if (path === "/_executor/session") return json(res, 200, { user: { id: user } });
        if (path === "/__preview/reset" && req.method === "POST") {
          const old = [...worlds.values()];
          worlds.clear();
          await Promise.all(old.map(async (w) => (await w).close()));
          changed();
          return json(res, 200, {});
        }
        if (path === "/__preview/agent" && req.method === "POST") {
          const w = await world(choice(req, "world", "seeded"));
          const text = `Checked in at ${new Date().toLocaleTimeString()}: queue is clear.`;
          await w.asAgent("mara", "post", { channel: "general", text, as: "triage-bot" });
          changed();
          return json(res, 200, {});
        }
        if ((path === "/api/export" && req.method === "GET") || (path === "/api/import" && req.method === "POST")) {
          const w = await world(choice(req, "world", "seeded"));
          const chunks: Buffer[] = [];
          if (req.method === "POST") for await (const chunk of req) chunks.push(chunk as Buffer);
          const response = await w.file(user, req.method, path, req.headers["content-type"], req.method === "POST" ? new Uint8Array(Buffer.concat(chunks)) : undefined);
          res.statusCode = response.status;
          response.headers.forEach((value, name) => res.setHeader(name, value));
          res.end(Buffer.from(await response.arrayBuffer()));
          if (response.ok && path === "/api/import") changed();
          return;
        }
        const tool = /^\/api\/tools\/([\w.]+)$/.exec(path)?.[1];
        if (!tool || req.method !== "POST") return next();
        try {
          const delay = Number(choice(req, "delay", "0"));
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          const w = await world(choice(req, "world", "seeded"));
          const response = await w.page(user, tool, await bodyOf(req));
          res.statusCode = response.status;
          res.setHeader("content-type", response.headers.get("content-type") ?? "application/json");
          res.end(Buffer.from(await response.arrayBuffer()));
          if (response.ok && w.isWrite(tool)) changed();
        } catch (error) {
          server.config.logger.error(String((error as Error).stack ?? error));
          json(res, 500, { error: String(error) });
        }
      });
    },
  };
}

export default defineConfig({
  root: here("../../ui"),
  appType: "spa",
  plugins: [tailwindcss(), board()],
  // `apps` ships TypeScript, so Vite transforms it for the backend instead of handing it to Node.
  ssr: { noExternal: ["apps"] },
  server: { port: 5199, strictPort: true, fs: { allow: [here("../..")] } },
});
