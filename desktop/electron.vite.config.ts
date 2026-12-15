import { resolve } from "node:path";
import { defineConfig } from "electron-vite";

// Main (ESM), the sandboxed preload (CommonJS: a sandboxed preload cannot
// load ES modules) and the renderer (React, served from src/renderer).
export default defineConfig({
  main: {
    build: { rollupOptions: { input: { index: resolve(import.meta.dirname, "src/main/index.ts") } } },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: resolve(import.meta.dirname, "src/preload/index.ts") },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, "src/renderer"),
    build: {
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
