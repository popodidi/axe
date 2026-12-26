/**
 * Sandboxed Electron preloads (`sandbox: true`) can only `require("electron")`:
 * any external `require("@axe-os/...")` or npm package throws before
 * `contextBridge.exposeInMainWorld("axe", api)` runs, leaving `window.axe`
 * undefined in the renderer. Build the real preload config in memory and verify
 * every emitted bundle is self-contained and executes under a sandboxed require.
 */
import { resolve } from "node:path";
import vm from "node:vm";
import { resolveConfig } from "electron-vite";
import { build } from "vite";
import { describe, expect, it, vi } from "vitest";

const DESKTOP_ROOT = resolve(import.meta.dirname, "../..");
const REQUIRE_RE = /\brequire\(\s*["']([^"']+)["']\s*\)/g;

describe("preload bundle", () => {
  it("bundles all non-electron dependencies so sandboxed preloads never externalize workspace or npm packages", async () => {
    const resolved = await resolveConfig(
      { configFile: resolve(DESKTOP_ROOT, "electron.vite.config.ts") },
      "build",
      "production",
    );
    const preloadConfig = resolved.config?.preload;
    expect(preloadConfig).toBeDefined();

    const result = await build({
      ...preloadConfig,
      configFile: false,
      logLevel: "silent",
      build: {
        ...preloadConfig?.build,
        write: false,
      },
    });

    const outputs = Array.isArray(result) ? result : [result];
    const chunks = outputs.flatMap((out) =>
      "output" in out ? out.output.filter((item) => item.type === "chunk") : [],
    );
    const byFile = new Map(chunks.map((c) => [c.fileName, c.code]));

    expect(byFile.has("index.cjs")).toBe(true);
    expect(byFile.has("widget-sandbox.cjs")).toBe(true);
    expect(byFile.has("browser-pane.cjs")).toBe(true);

    for (const [fileName, code] of byFile) {
      const specifiers = [...code.matchAll(REQUIRE_RE)].map((m) => m[1]);
      expect(specifiers, `${fileName} must only require("electron")`).toEqual(
        specifiers.map(() => "electron"),
      );
      expect(specifiers.some((s) => s.startsWith("@axe-os/"))).toBe(false);
    }

    // Execute the built preload bundle with a sandbox-like require() that only
    // permits "electron", proving window.axe is exposed without external modules.
    const exposed: Record<string, unknown> = {};
    const sandboxRequire = (id: string) => {
      if (id !== "electron") throw new Error(`module not found in sandboxed preload: ${id}`);
      return {
        contextBridge: { exposeInMainWorld: (k: string, v: unknown) => void (exposed[k] = v) },
        ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
      };
    };
    const mod = { exports: {} };
    vm.runInNewContext(byFile.get("index.cjs")!, {
      require: sandboxRequire,
      process: { argv: [] },
      module: mod,
      exports: mod.exports,
    });
    expect(Object.keys(exposed)).toEqual(["axe"]);
    expect(typeof (exposed.axe as Record<string, unknown>).getState).toBe("function");

    // The browser panes' preload (the Control Plane's sealing bridge, task
    // 4269) offers `axeDesktop.seal` only when Main allows this page.
    for (const allowed of [true, false]) {
      const paneExposed: Record<string, unknown> = {};
      const invoke = vi.fn(async (channel: string) => (channel === "axe:pane-seal-allowed" ? allowed : { ok: true, sealed: "s", fingerprint: "f" }));
      const paneRequire = (id: string) => {
        if (id !== "electron") throw new Error(`module not found in sandboxed preload: ${id}`);
        return { contextBridge: { exposeInMainWorld: (k: string, v: unknown) => void (paneExposed[k] = v) }, ipcRenderer: { invoke } };
      };
      const paneMod = { exports: {} };
      vm.runInNewContext(byFile.get("browser-pane.cjs")!, { require: paneRequire, module: paneMod, exports: paneMod.exports });
      await new Promise((r) => setTimeout(r, 0));
      expect(invoke).toHaveBeenCalledWith("axe:pane-seal-allowed");
      if (!allowed) {
        expect(paneExposed).toEqual({});
        continue;
      }
      expect(Object.keys(paneExposed)).toEqual(["axeDesktop"]);
      const seal = (paneExposed.axeDesktop as { seal: (r: unknown) => Promise<unknown> }).seal;
      await expect(seal({ link: "l" })).resolves.toEqual({ ok: true, sealed: "s", fingerprint: "f" });
      expect(invoke).toHaveBeenLastCalledWith("axe:pane-seal", { link: "l" });
    }
  });
});
