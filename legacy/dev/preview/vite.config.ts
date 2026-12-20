// Dev-only preview of ui/: Vite serves the real UI, with `apps/client` and
// `apps/react` swapped for shims that call this server, which runs the app's
// real tool handlers over an in-memory board (see board.ts and seed.ts).
//
//   npm run preview                 seeded board, acting as josh (the admin)
//   http://localhost:5199/?user=mara   act as another member
//   http://localhost:5199/?world=empty an empty board, for empty states
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin, type ViteDevServer } from "vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

function board(): Plugin {
  return {
    name: "board-preview",
    configureServer(server: ViteDevServer) {
      const worlds = new Map<string, Promise<{ call: (h: string, n: string, i: unknown) => Promise<unknown> }>>();
      const world = async (name: string) => {
        if (!worlds.has(name)) {
          worlds.set(
            name,
            server.ssrLoadModule(here("./board.ts")).then((m) => m.makeWorld(name !== "empty")),
          );
        }
        return worlds.get(name)!;
      };
      server.middlewares.use(async (req, res, next) => {
        const match = /^\/__preview\/(query|mutate|reset)/.exec(req.url ?? "");
        if (!match || req.method !== "POST") return next();
        if (match[1] === "reset") {
          worlds.clear();
          res.end("{}");
          return;
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        const { name, input } = JSON.parse(body);
        const cookies = Object.fromEntries((req.headers.cookie ?? "").split("; ").map((c) => c.split("=")));
        const delay = Number(cookies["preview-delay"] ?? 0);
        if (delay) await new Promise((r) => setTimeout(r, delay));
        res.setHeader("content-type", "application/json");
        try {
          const w = await world(cookies["preview-world"] ?? "seeded");
          const value = await w.call(String(req.headers["x-preview-user"] ?? "josh"), name, input);
          res.end(JSON.stringify({ value }));
        } catch (error) {
          const e = error as Error;
          // The host reports an operation's BoardError with its name and code, as `BoardError (code): code: message`.
          const code = /^(\w+): /.exec(e.message)?.[1];
          res.statusCode = 400;
          res.end(JSON.stringify({ error: code ? `${e.name} (${code}): ${e.message}` : e.message }));
        }
      });
      // `?world=empty` and `?delay=800` pick the board and a simulated latency for the tab.
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://x");
        for (const key of ["world", "delay"]) {
          const value = url.searchParams.get(key);
          if (value !== null) res.appendHeader("set-cookie", `preview-${key}=${value}; Path=/`);
        }
        next();
      });
    },
  };
}

export default defineConfig({
  root: here("../../ui"),
  appType: "spa",
  plugins: [tailwindcss(), board()],
  resolve: {
    alias: [
      { find: /^apps\/client$/, replacement: here("./shims/client.ts") },
      { find: /^apps\/react$/, replacement: here("./shims/react.ts") },
      { find: /^tailwindcss$/, replacement: here("./node_modules/tailwindcss/index.css") },
    ],
  },
  server: { port: 5199, strictPort: true, fs: { allow: [here("../..")] } },
});
