import { resolve } from "node:path";
import { defineConfig } from "electron-vite";

// Opt-in local profiling build emits hidden source maps without changing production builds.
const profileBuild = process.env.PROFILE_BUILD === "1";

// Main (ESM, its npm dependencies bundled in), the sandboxed preload (CommonJS: a sandboxed preload cannot
// load ES modules) and the renderer (React, served from src/renderer).
export default defineConfig({
  main: {
    build: {
      ...(profileBuild ? { sourcemap: "hidden" as const } : {}),
      // Bundled, not left in node_modules: the packaged app ships only out/
      // (electron-builder.common.yml). @axe-os/ui gives Main only the sandbox tokens.css text.
      externalizeDeps: { exclude: ["ws", "electron-updater", "ajv", "smol-toml", "@axe-os/api-types", "@axe-os/client-core", "@axe-os/data-hub", "@axe-os/tokens", "@axe-os/ui", "@axe/sealed-form"] },
      rollupOptions: { input: { index: resolve(import.meta.dirname, "src/main/index.ts") } },
    },
  },
  preload: {
    build: {
      // Sandboxed preloads (`sandbox: true`) can only `require("electron")`,
      // never npm or workspace packages like `@axe-os/api-types`.
      externalizeDeps: false,
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/preload/index.ts"),
          "widget-sandbox": resolve(import.meta.dirname, "src/preload/widget-sandbox.ts"),
          "browser-pane": resolve(import.meta.dirname, "src/preload/browser-pane.ts"),
        },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, "src/renderer"),
    build: {
      ...(profileBuild ? { sourcemap: "hidden" as const } : {}),
      // Fonts stay files: the renderer's CSP allows fonts from 'self' only,
      // so an inlined `data:` font (KaTeX's smallest) would be refused.
      assetsInlineLimit: (file: string) => (/\.(woff2?|ttf)$/.test(file) ? false : undefined),
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, "src/renderer/index.html") },
        // TanStack Query marks its modules "use client" (meaningless here).
        onwarn(w, warn) {
          if (w.code !== "MODULE_LEVEL_DIRECTIVE") warn(w);
        },
      },
    },
  },
});
