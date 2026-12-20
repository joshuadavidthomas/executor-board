// The page's build: Executor builds a page with a `ui/vite.config.ts` with the
// app's own Vite, and the `executor` CLI uploads `ui/dist/` (apps 2 page.md,
// "Vite, when the page needs it"). Cloud's own page build only allows React,
// Effect, @effect/atom-react and `apps`; this page also uses TanStack Router
// and Query and Heroicons. `npm run build` builds it here.
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true },
});
