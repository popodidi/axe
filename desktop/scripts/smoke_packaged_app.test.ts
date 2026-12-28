import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TerminalManager } from "../src/main/terminal/terminal-manager";
import { parseTerminalCall, type TerminalEvent } from "../src/shared/terminal";
import {
  buildCleanEnv,
  createLogBuffer,
  evaluateSmokeObservations,
  findFatalStderrLines,
  onlyApp,
  parseArgs,
  redactDiagnostics,
  runShell,
} from "./smoke_packaged_app.mjs";

function passingObservations() {
  return {
    main: {
      isPackaged: true,
      version: "0.16.0-edge.283.abc1234",
      userData: "/private/tmp/axe-desktop-smoke-123/user-data",
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    },
    expectedVersion: "0.16.0-edge.283.abc1234",
    expectedUserDataDir: "/private/tmp/axe-desktop-smoke-123/user-data",
    fatalStderrLines: [],
    rendererCrashed: false,
    pageErrors: [],
    consoleErrors: [],
    renderer: {
      readyState: "complete",
      windowRequireType: "undefined",
      windowProcessType: "undefined",
      windowAxeType: "object",
      windowAxeKeyCount: 118,
      methodTypes: {
        getState: "function",
        getProfiles: "function",
        detectLocalServer: "function",
        onState: "function",
      },
      rootChildCount: 1,
      rootTextLength: 42,
      rootWidth: 1280,
      rootHeight: 860,
      firstScreenVisible: true,
      ipcProfilesOk: true,
      ipcStateOk: true,
      shell: { ran: true, end: { code: 3, signal: null } as { code: number | null; signal: number | null; failed?: boolean } },
    },
  };
}

describe("smoke_packaged_app", () => {
  it("fails when the terminal's shell did not run", () => {
    const obs = passingObservations();
    obs.renderer.shell = { ran: false, end: { code: null, signal: null, failed: true } };
    expect(evaluateSmokeObservations(obs)).toEqual([expect.stringContaining("the terminal's shell did not run a command")]);
  });

  // The packaged app itself only runs on a Mac after the merge: here its own check and sessions take the calls.
  it("runs a command in a shell with calls the app accepts", async () => {
    const typed: string[] = [];
    const manager = new TerminalManager((_source, _owner, _size, on) => ({
      write(bytes) {
        typed.push(new TextDecoder().decode(bytes));
        on.data(new TextEncoder().encode("axe-42\r\n"));
        on.end({ code: 3, signal: null });
      },
      resize() {},
      pause() {},
      resume() {},
      close() {},
    }));
    let listener: ((e: TerminalEvent) => void) | null = null;
    vi.stubGlobal("window", {
      axe: {
        onTerminal(cb: (e: TerminalEvent) => void) {
          listener = cb;
          return () => (listener = null);
        },
        terminal(pane: unknown, raw: unknown) {
          const parsed = parseTerminalCall(pane, raw);
          if (!parsed) throw new Error(`the app drops this call: ${JSON.stringify(raw)}`);
          // Main answers later, as over IPC.
          const send = (news: object) => queueMicrotask(() => listener?.({ ...news, paneId: parsed.paneId } as TerminalEvent));
          manager.call(parsed.paneId, { id: 1, send }, parsed.call);
        },
      },
    });
    try {
      expect(await runShell()).toEqual({ ran: true, end: { code: 3, signal: null } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(typed).toEqual(["echo axe-$((40+2)); exit 3\r"]);
  });

  it("passes when packaged app reaches usable first screen with window.axe", () => {
    expect(evaluateSmokeObservations(passingObservations())).toEqual([]);
  });

  it("fails when preload is missing or window.axe is undefined", () => {
    const obs = passingObservations();
    obs.fatalStderrLines = ["Unable to load preload script: /app/out/preload/index.cjs"];
    obs.renderer.windowAxeType = "undefined";
    obs.renderer.windowAxeKeyCount = 0;
    obs.renderer.methodTypes = {
      getState: "undefined",
      getProfiles: "undefined",
      detectLocalServer: "undefined",
      onState: "undefined",
    };
    obs.renderer.firstScreenVisible = false;
    obs.renderer.rootChildCount = 0;
    obs.renderer.rootTextLength = 0;
    obs.renderer.ipcProfilesOk = false;
    obs.renderer.ipcProfilesError = "window.axe.getProfiles is not a function";

    const failures = evaluateSmokeObservations(obs);
    expect(failures.some((f) => f.includes("Unable to load preload script"))).toBe(true);
    expect(failures.some((f) => f.includes("window.axe missing or empty"))).toBe(true);
    expect(failures.some((f) => f.includes("blank window"))).toBe(true);
    expect(failures.some((f) => f.includes("first screen"))).toBe(true);
  });

  it("fails when renderer throws a pageerror, logs console.error, or crashes", () => {
    const obs = passingObservations();
    obs.pageErrors = ["TypeError: Cannot read properties of undefined (reading 'getProfiles')"];
    obs.consoleErrors = ["Uncaught TypeError: boom"];
    obs.rendererCrashed = true;

    const failures = evaluateSmokeObservations(obs);
    expect(failures.some((f) => f.includes("uncaught renderer pageerror"))).toBe(true);
    expect(failures.some((f) => f.includes("renderer console.error"))).toBe(true);
    expect(failures.some((f) => f.includes("renderer process crashed"))).toBe(true);
  });

  it("fails when app is not packaged, version mismatches, or userData escapes temp dir", () => {
    const obs = passingObservations();
    obs.main.isPackaged = false;
    obs.main.version = "0.0.1";
    obs.main.userData = "/Users/real/Library/Application Support/Axe Desktop";

    const failures = evaluateSmokeObservations(obs);
    expect(failures.some((f) => f.includes("app.isPackaged=true"))).toBe(true);
    expect(failures.some((f) => f.includes("expected app version"))).toBe(true);
    expect(failures.some((f) => f.includes("expected isolated userData"))).toBe(true);
  });

  it("finds the one app in a mounted dmg: Axe.app or Axe Edge.app", () => {
    for (const name of ["Axe.app", "Axe Edge.app"]) {
      const dir = mkdtempSync(join(tmpdir(), "axe-smoke-dmg-"));
      mkdirSync(join(dir, name));
      symlinkSync("/Applications", join(dir, "Applications"));
      expect(onlyApp(dir)).toBe(join(dir, name));
    }
    expect(() => onlyApp(mkdtempSync(join(tmpdir(), "axe-smoke-dmg-")))).toThrow("expected one app");
  });

  it("buildCleanEnv strips credentials and isolates HOME and userData", () => {
    const env = buildCleanEnv({
      homeDir: "/tmp/h",
      userDataDir: "/tmp/u",
      tmpDir: "/tmp/t",
      baseEnv: {
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        GITHUB_TOKEN: "gho_secretsecretsecret",
        MAC_CSC_LINK: "base64cert",
        APPLE_APP_SPECIFIC_PASSWORD: "apppassword",
        AXE_TOKEN: "axe_secretsecretsecret",
        AXE_SERVER: "https://prod.example.com",
      },
    });
    expect(env.HOME).toBe("/tmp/h");
    expect(env.AXE_DESKTOP_USER_DATA).toBe("/tmp/u");
    expect(env.AXE_DESKTOP_SUPERVISOR).toBe("none");
    expect(env.AXE_DESKTOP_IMPORT_FROM).toBe("/tmp/h/no-axe");
    expect("GITHUB_TOKEN" in env).toBe(false);
    expect("MAC_CSC_LINK" in env).toBe(false);
    expect("APPLE_APP_SPECIFIC_PASSWORD" in env).toBe(false);
    expect("AXE_TOKEN" in env).toBe(false);
    expect("AXE_SERVER" in env).toBe(false);
  });

  it("detects fatal Electron preload/main stderr lines without matching benign warnings", () => {
    const stderr = [
      "[1234:0101/000000.000:ERROR:mach_port_rendezvous.cc(383)] bootstrap_look_up: Permission denied",
      "Unable to load preload script: /Volumes/Axe/Axe Desktop.app/Contents/Resources/app.asar/out/preload/index.cjs",
      "Error: module not found: @axe-os/api-types",
    ].join("\n");
    expect(findFatalStderrLines(stderr)).toEqual([
      "Unable to load preload script: /Volumes/Axe/Axe Desktop.app/Contents/Resources/app.asar/out/preload/index.cjs",
    ]);
  });

  it("redacts token-like values and bounds log buffers", () => {
    expect(redactDiagnostics("Authorization: Bearer abcdef1234567890 gho_1234567890abcdef axe_1234567890abcdef")).toBe(
      "Authorization: Bearer [REDACTED] [REDACTED] [REDACTED]",
    );
    const buf = createLogBuffer(10);
    buf.push("123456");
    buf.push("789012345");
    expect(buf.text()).toContain("1234567890");
    expect(buf.text()).toContain("truncated at 10 bytes");
  });

  it("parses CLI arguments and rejects invalid values", () => {
    expect(
      parseArgs([
        "--dmg",
        "desktop/dist/Axe.dmg",
        "--expect-version",
        "0.16.0-edge.1.abc1234",
        "--timeout-ms",
        "45000",
        "--diagnostics-dir",
        "/tmp/diag",
      ]),
    ).toMatchObject({
      dmg: "desktop/dist/Axe.dmg",
      expectVersion: "0.16.0-edge.1.abc1234",
      timeoutMs: 45000,
      diagnosticsDir: "/tmp/diag",
    });
    expect(() => parseArgs(["--timeout-ms", "0"])).toThrow();
    expect(() => parseArgs(["--unknown"])).toThrow();
  });
});
