#!/usr/bin/env node
/**
 * Packaged Axe smoke check (macOS distribution gate).
 *
 * Launches the actual packaged `Axe.app` or `Axe Edge.app` (directly via
 * `--app`, also under another bundle name such as an updated
 * `Axe Desktop.app`, or the one app in a `--dmg` mounted read-only; its
 * executable is Info.plist's `CFBundleExecutable`) with a clean temporary
 * HOME and
 * `AXE_DESKTOP_USER_DATA`, zero real user data, and an allowlisted environment
 * with no production credentials.
 *
 * Verifies within a bounded startup timeout:
 *   1. Main process reports `app.isPackaged === true`, expected version (if
 *      `--expect-version` is given), isolated `userData` inside the temp dir,
 *      and sandboxed `webPreferences` (`sandbox: true`, `contextIsolation: true`,
 *      `nodeIntegration: false`).
 *   2. No preload errors, uncaught main/renderer exceptions, console errors,
 *      or renderer crashes.
 *   3. `window.axe` is exposed with core IPC methods and live IPC works
 *      (`window.axe.getProfiles()` returns only the first run's profile on the
 *      clean temp profile, `window.axe.getState()` succeeds).
 *   4. The window is non-blank and reaches the usable first run
 *      ("Connect your AI account" heading + the way to another server).
 *      Nothing is started on this Mac (`AXE_DESKTOP_SUPERVISOR=none`).
 *   5. A terminal opens a shell from the bundled `axe`, runs a command in it
 *      and reports its exit code.
 *   6. Always cleans up the Electron process (graceful close, then SIGTERM /
 *      SIGKILL), removes the temporary profile directory, and detaches any
 *      mounted DMG. Captures safe diagnostic logs on failure.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_LOG_BYTES = 256 * 1024;
export const REQUIRED_AXE_METHODS = ["getState", "getProfiles", "detectLocalServer", "onState"];

export const FATAL_STDERR_PATTERNS = [
  /Unable to load preload script/i,
  /preload-error/i,
  /Uncaught Exception:/i,
  /Renderer process gone/i,
];

/**
 * Opens a shell in a terminal, types a command and waits for its end. Runs in
 * the page (Playwright sends its source): only `window` and its own names.
 */
export function runShell() {
  const { axe } = window;
  return new Promise((done) => {
    const size = { cols: 80, rows: 24 };
    let text = "";
    let typed = false;
    const over = (result) => {
      clearTimeout(timer);
      off();
      done({ ran: text.includes("axe-42"), ...result });
    };
    const timer = setTimeout(() => over({ timedOut: true }), 10_000);
    const off = axe.onTerminal((e) => {
      if (e.type === "data") text += new TextDecoder().decode(e.data);
      else if (e.type === "end") over({ end: e.end });
      else if (e.type === "screen" && e.screen && !typed) {
        typed = true;
        axe.terminal("smoke", { op: "write", to: e.screen.sessionId, data: new TextEncoder().encode("echo axe-$((40+2)); exit 3\r") });
      }
    });
    axe.terminal("smoke", { op: "attach", size });
    axe.terminal("smoke", { op: "start", source: { source: "local" }, owner: false, after: null, size });
  }).catch((e) => ({ error: String(e) }));
}

/** Redact bearer/token-like values from diagnostic logs before persisting. */
export function redactDiagnostics(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|axe_[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]");
}

/** Bounded string buffer for child stdout/stderr capture. */
export function createLogBuffer(maxBytes = MAX_LOG_BYTES) {
  let buf = "";
  let truncated = false;
  return {
    push(chunk) {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buf.length >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - buf.length;
      if (s.length > remaining) {
        buf += s.slice(0, remaining);
        truncated = true;
      } else {
        buf += s;
      }
    },
    text() {
      return truncated ? `${buf}\n...[truncated at ${maxBytes} bytes]\n` : buf;
    },
  };
}

/** Extract fatal/preload error lines from Electron stderr. */
export function findFatalStderrLines(stderr) {
  const matches = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FATAL_STDERR_PATTERNS.some((re) => re.test(trimmed))) {
      matches.push(trimmed);
    }
  }
  return matches;
}

/** Build a clean, credential-free allowlisted environment for the smoke launch. */
/** An app bundle's executable name: Info.plist's CFBundleExecutable (macOS), else the bundle's name. */
export function executableOf(app) {
  const r = spawnSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", join(app, "Contents", "Info.plist")], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : basename(app, ".app");
}

/** The one `.app` in a mounted dmg. */
export function onlyApp(dir) {
  const apps = readdirSync(dir).filter((n) => n.endsWith(".app"));
  if (apps.length !== 1) throw new Error(`expected one app in ${dir}, found ${apps.length ? apps.join(", ") : "none"}`);
  return join(dir, apps[0]);
}

export function buildCleanEnv({ homeDir, userDataDir, tmpDir, baseEnv = process.env }) {
  return {
    PATH: baseEnv.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    TMPDIR: tmpDir,
    LANG: baseEnv.LANG ?? "en_US.UTF-8",
    AXE_DESKTOP_USER_DATA: userDataDir,
    AXE_DESKTOP_SUPERVISOR: "none",
    AXE_DESKTOP_UPDATE_API: "http://127.0.0.1:9",
    // Axe Edge never offers to import a real Axe's profiles here.
    AXE_DESKTOP_IMPORT_FROM: join(homeDir, "no-axe"),
    ELECTRON_ENABLE_LOGGING: "1",
  };
}

/**
 * Validate collected main-process, renderer, and error observations.
 * Returns an array of human-readable failure reasons (empty means pass).
 */
export function evaluateSmokeObservations(obs) {
  const failures = [];

  if (!obs.main) {
    failures.push("main process metadata was not collected");
  } else {
    if (obs.main.isPackaged !== true) {
      failures.push(`expected app.isPackaged=true, got ${String(obs.main.isPackaged)}`);
    }
    if (obs.expectedVersion && obs.main.version !== obs.expectedVersion) {
      failures.push(`expected app version ${obs.expectedVersion}, got ${String(obs.main.version)}`);
    }
    if (obs.expectedUserDataDir && obs.main.userData !== obs.expectedUserDataDir) {
      failures.push(`expected isolated userData ${obs.expectedUserDataDir}, got ${String(obs.main.userData)}`);
    }
    const prefs = obs.main.webPreferences;
    if (!prefs || prefs.sandbox !== true || prefs.contextIsolation !== true || prefs.nodeIntegration !== false) {
      failures.push(`unexpected webPreferences: ${JSON.stringify(prefs ?? null)}`);
    }
  }

  for (const line of obs.fatalStderrLines ?? []) {
    failures.push(`fatal Electron stderr: ${line}`);
  }
  if (obs.rendererCrashed) {
    failures.push("renderer process crashed");
  }
  for (const err of obs.pageErrors ?? []) {
    failures.push(`uncaught renderer pageerror: ${err}`);
  }
  for (const err of obs.consoleErrors ?? []) {
    failures.push(`renderer console.error: ${err}`);
  }

  const r = obs.renderer;
  if (!r) {
    failures.push("renderer probe did not complete");
  } else {
    if (r.windowRequireType !== "undefined" || r.windowProcessType !== "undefined") {
      failures.push(`renderer sandbox leak: require=${r.windowRequireType}, process=${r.windowProcessType}`);
    }
    if (r.windowAxeType !== "object" || !r.windowAxeKeyCount || r.windowAxeKeyCount <= 0) {
      failures.push(`window.axe missing or empty (type=${String(r.windowAxeType)}, keys=${String(r.windowAxeKeyCount ?? 0)})`);
    }
    const missingMethods = REQUIRED_AXE_METHODS.filter((m) => r.methodTypes?.[m] !== "function");
    if (missingMethods.length > 0) {
      failures.push(`window.axe missing required methods: ${missingMethods.join(", ")}`);
    }
    if (r.readyState !== "complete") {
      failures.push(`document.readyState expected "complete", got ${JSON.stringify(r.readyState)}`);
    }
    if (!r.rootChildCount || r.rootChildCount <= 0 || !r.rootTextLength || r.rootTextLength <= 0) {
      failures.push(`blank window: #root children=${String(r.rootChildCount ?? 0)}, textLength=${String(r.rootTextLength ?? 0)}`);
    }
    if (!r.rootWidth || r.rootWidth <= 0 || !r.rootHeight || r.rootHeight <= 0) {
      failures.push(`zero-size #root bounding box: ${String(r.rootWidth ?? 0)}x${String(r.rootHeight ?? 0)}`);
    }
    if (!r.firstScreenVisible) {
      failures.push("first screen (Connect your AI account) did not become visible");
    }
    if (r.ipcProfilesOk !== true) {
      failures.push(`window.axe.getProfiles() IPC check failed: ${String(r.ipcProfilesError ?? "unexpected result")}`);
    }
    if (r.shell?.ran !== true || r.shell.end?.code !== 3) {
      failures.push(`the terminal's shell did not run a command: ${JSON.stringify(r.shell ?? null)}`);
    }
    if (r.ipcStateOk !== true) {
      failures.push(`window.axe.getState() IPC check failed: ${String(r.ipcStateError ?? "unexpected result")}`);
    }
  }

  return failures;
}

export function parseArgs(argv) {
  const opts = {
    app: "",
    dmg: "",
    expectVersion: "",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    diagnosticsDir: "",
    summaryFile: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === "--app") opts.app = next();
    else if (arg === "--dmg") opts.dmg = next();
    else if (arg === "--expect-version") opts.expectVersion = next();
    else if (arg === "--timeout-ms") {
      const n = Number(next());
      if (!Number.isFinite(n) || n <= 0) throw new Error(`invalid --timeout-ms: ${argv[i]}`);
      opts.timeoutMs = Math.floor(n);
    } else if (arg === "--diagnostics-dir") opts.diagnosticsDir = next();
    else if (arg === "--summary-file") opts.summaryFile = next();
    else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

const delay = (ms) =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

function withTimeout(promise, ms, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms);
    timer.unref?.();
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolvePromise(v);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ensureProcessStopped(pid) {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await delay(100);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

function mountDmg(dmgPath) {
  const mountDir = mkdtempSync(join(tmpdir(), "axe-desktop-dmg-"));
  const res = spawnSync("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, dmgPath], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    rmSync(mountDir, { recursive: true, force: true });
    throw new Error(`hdiutil attach failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return mountDir;
}

function detachDmg(mountDir) {
  if (!mountDir) return;
  const first = spawnSync("hdiutil", ["detach", mountDir], { encoding: "utf8", timeout: 15_000 });
  if (first.status !== 0) {
    spawnSync("hdiutil", ["detach", "-force", mountDir], { encoding: "utf8", timeout: 15_000 });
  }
  rmSync(mountDir, { recursive: true, force: true });
}

function writeDiagnostics(diagnosticsDir, summary, logs) {
  if (!diagnosticsDir) return;
  mkdirSync(diagnosticsDir, { recursive: true });
  writeFileSync(join(diagnosticsDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  if (!summary.passed) {
    writeFileSync(join(diagnosticsDir, "stdout.log"), redactDiagnostics(logs.stdout), "utf8");
    writeFileSync(join(diagnosticsDir, "stderr.log"), redactDiagnostics(logs.stderr), "utf8");
    writeFileSync(join(diagnosticsDir, "console.log"), redactDiagnostics(logs.consoleLines.join("\n") + "\n"), "utf8");
  }
}

export async function runPackagedSmoke(opts) {
  const startedAt = Date.now();
  const deadline = startedAt + opts.timeoutMs;
  const remainingMs = () => Math.max(1_000, deadline - Date.now());
  const logStep = (msg) => console.error(`[smoke +${Date.now() - startedAt}ms] ${msg}`);

  if (!opts.app && !opts.dmg) {
    throw new Error("must provide either --app <path/to/Axe.app> or --dmg <path/to/file.dmg>");
  }

  let mountDir = "";
  let appBundlePath = opts.app ? resolve(opts.app) : "";
  const workDir = mkdtempSync(join(tmpdir(), "axe-desktop-smoke-"));
  const homeDir = join(workDir, "home");
  const userDataDir = join(workDir, "user-data");
  const tmpSubDir = join(workDir, "tmp");
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpSubDir, { recursive: true, mode: 0o700 });
  // Its uploads and update checks would be counted as an install.
  mkdirSync(join(homeDir, ".config", "axe"), { recursive: true });
  // Without one, zsh greets a new user with questions.
  writeFileSync(join(homeDir, ".zshrc"), "");
  writeFileSync(join(homeDir, ".config", "axe", "config.toml"), '[telemetry]\nendpoint = "http://127.0.0.1:9"\n');
  const expectedUserDataDir = realpathSync(userDataDir);

  const stdoutBuf = createLogBuffer();
  const stderrBuf = createLogBuffer();
  const consoleLines = [];
  const consoleErrors = [];
  const pageErrors = [];
  let rendererCrashed = false;
  let electronApp = null;
  let page = null;
  let childPid = 0;

  let mainMeta = null;
  let rendererMeta = null;
  let launchError = null;

  try {
    if (opts.dmg) {
      const dmgPath = resolve(opts.dmg);
      if (!existsSync(dmgPath)) throw new Error(`DMG not found: ${dmgPath}`);
      logStep(`mounting DMG ${dmgPath}`);
      mountDir = mountDmg(dmgPath);
      appBundlePath = onlyApp(mountDir);
      logStep(`mounted DMG at ${mountDir}`);
    }

    const executablePath = join(appBundlePath, "Contents", "MacOS", executableOf(appBundlePath));
    if (!existsSync(executablePath)) {
      throw new Error(`packaged executable not found: ${executablePath}`);
    }

    const { _electron: electron } = await import("@playwright/test");
    const env = buildCleanEnv({ homeDir, userDataDir, tmpDir: tmpSubDir });

    let fastFailResolve;
    let fastFailTriggered = false;
    const fastFailPromise = new Promise((res) => {
      fastFailResolve = res;
    });
    const triggerFastFail = (reason) => {
      if (fastFailTriggered) return;
      fastFailTriggered = true;
      // Give stderr/console a short window to flush related lines before failing fast.
      const t = setTimeout(() => fastFailResolve(reason), 1_500);
      t.unref?.();
    };

    logStep(`launching packaged app ${executablePath}`);
    electronApp = await electron.launch({
      executablePath,
      // On headless macOS CI runners, Chromium's OSCrypt/safeStorage otherwise
      // blocks the main process on a modal macOS Keychain prompt for ad-hoc
      // signed bundles under a fresh temp HOME.
      args: process.platform === "darwin" ? ["--use-mock-keychain"] : [],
      env,
      timeout: remainingMs(),
    });

    const child = electronApp.process();
    childPid = child?.pid ?? 0;
    logStep(`launched electron pid=${childPid}`);
    child?.stdout?.on("data", (chunk) => stdoutBuf.push(chunk));
    child?.stderr?.on("data", (chunk) => {
      stderrBuf.push(chunk);
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (findFatalStderrLines(s).length > 0) {
        triggerFastFail("fatal preload/main error in Electron stderr");
      }
    });
    child?.on("exit", (code, signal) => {
      if (code !== 0) {
        triggerFastFail(`Electron process exited prematurely (code=${String(code)}, signal=${String(signal)})`);
      }
    });

    logStep("waiting for firstWindow");
    page = await Promise.race([
      electronApp.firstWindow({ timeout: remainingMs() }),
      fastFailPromise.then((reason) => {
        throw new Error(reason);
      }),
    ]);
    logStep("firstWindow acquired");

    page.on("pageerror", (err) => {
      const msg = err?.stack || err?.message || String(err);
      pageErrors.push(msg);
      consoleLines.push(`[pageerror] ${msg}`);
      triggerFastFail(`uncaught renderer pageerror: ${err?.message || String(err)}`);
    });
    page.on("crash", () => {
      rendererCrashed = true;
      consoleLines.push("[crash] renderer process crashed");
      triggerFastFail("renderer process crashed");
    });
    page.on("console", (msg) => {
      const text = msg.text();
      consoleLines.push(`[console.${msg.type()}] ${text}`);
      if (msg.type() === "error") {
        consoleErrors.push(text);
      }
    });

    logStep("evaluating main metadata");
    mainMeta = await withTimeout(
      electronApp.evaluate(({ BrowserWindow, app }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const wc = win?.webContents;
        const prefs = wc && typeof wc.getLastWebPreferences === "function" ? wc.getLastWebPreferences() : null;
        return {
          isPackaged: app.isPackaged,
          version: app.getVersion(),
          userData: app.getPath("userData"),
          windowCount: BrowserWindow.getAllWindows().length,
          webPreferences: prefs
            ? {
                sandbox: prefs.sandbox,
                contextIsolation: prefs.contextIsolation,
                nodeIntegration: prefs.nodeIntegration,
              }
            : null,
        };
      }),
      Math.min(15_000, remainingMs()),
      "main metadata evaluation",
    );

    // Normalize macOS symlinked temp paths (/var -> /private/var) for comparison.
    if (mainMeta?.userData && existsSync(mainMeta.userData)) {
      mainMeta.userData = realpathSync(mainMeta.userData);
    }

    logStep("waiting for first screen");
    let firstScreenVisible = false;
    try {
      await Promise.race([
        (async () => {
          await page.waitForLoadState("domcontentloaded", { timeout: remainingMs() });
          await page.getByRole("heading", { name: "Connect your AI account" }).waitFor({ state: "visible", timeout: remainingMs() });
          await page.getByTestId("first-run").waitFor({ state: "visible", timeout: remainingMs() });
          await page.getByRole("button", { name: "Use Axe Cloud or your own server" }).waitFor({ state: "visible", timeout: remainingMs() });
          firstScreenVisible = true;
        })(),
        fastFailPromise.then((reason) => {
          throw new Error(reason);
        }),
      ]);
      logStep("first screen visible");
    } catch (err) {
      launchError = err instanceof Error ? err.message : String(err);
      logStep(`first screen wait failed: ${launchError}`);
    }

    // Brief settle so any late synchronous/microtask errors surface before probing.
    await delay(500);

    logStep("evaluating renderer surface and IPC");
    try {
      rendererMeta = await withTimeout(
        page.evaluate(async (requiredMethods) => {
          const w = window;
          const axe = w.axe;
          const methodTypes = {};
          for (const m of requiredMethods) {
            methodTypes[m] = axe && typeof axe === "object" ? typeof axe[m] : "undefined";
          }
          const root = document.getElementById("root");
          const rect = root?.getBoundingClientRect();

          let ipcProfilesOk = false;
          let ipcProfilesError = null;
          if (axe && typeof axe.getProfiles === "function") {
            try {
              const res = await axe.getProfiles();
              ipcProfilesOk = Boolean(res && Array.isArray(res.profiles) && res.profiles.length === 1 && res.profiles[0].setup === true);
              if (!ipcProfilesOk) ipcProfilesError = `unexpected profiles payload: ${JSON.stringify(res)}`;
            } catch (e) {
              ipcProfilesError = e instanceof Error ? e.message : String(e);
            }
          } else {
            ipcProfilesError = "window.axe.getProfiles is not a function";
          }

          let ipcStateOk = false;
          let ipcStateError = null;
          if (axe && typeof axe.getState === "function") {
            try {
              const res = await axe.getState();
              ipcStateOk = Boolean(res && typeof res === "object");
              if (!ipcStateOk) ipcStateError = `unexpected state payload: ${JSON.stringify(res)}`;
            } catch (e) {
              ipcStateError = e instanceof Error ? e.message : String(e);
            }
          } else {
            ipcStateError = "window.axe.getState is not a function";
          }

          return {
            readyState: document.readyState,
            title: document.title,
            windowRequireType: typeof w.require,
            windowProcessType: typeof w.process,
            windowAxeType: axe === null ? "null" : typeof axe,
            windowAxeKeyCount: axe && typeof axe === "object" ? Object.keys(axe).length : 0,
            methodTypes,
            rootChildCount: root?.childElementCount ?? 0,
            rootTextLength: root?.innerText?.trim().length ?? 0,
            rootWidth: Math.round(rect?.width ?? 0),
            rootHeight: Math.round(rect?.height ?? 0),
            ipcProfilesOk,
            ipcProfilesError,
            ipcStateOk,
            ipcStateError,
          };
        }, REQUIRED_AXE_METHODS),
        25_000,
        "renderer surface and IPC evaluation",
      );
      rendererMeta.shell = await withTimeout(page.evaluate(runShell), 15_000, "terminal shell evaluation");
      rendererMeta.firstScreenVisible = firstScreenVisible;
      logStep(`renderer evaluated (window.axe keys=${rendererMeta.windowAxeKeyCount})`);
    } catch (err) {
      if (!launchError) launchError = `renderer evaluation failed: ${err instanceof Error ? err.message : String(err)}`;
      logStep(`renderer evaluation failed: ${launchError}`);
    }
  } catch (err) {
    launchError = err instanceof Error ? err.message : String(err);
    logStep(`launch/probe error: ${launchError}`);
  }

  const fatalStderrLines = findFatalStderrLines(stderrBuf.text());
  const failures = evaluateSmokeObservations({
    main: mainMeta,
    renderer: rendererMeta,
    expectedVersion: opts.expectVersion || undefined,
    expectedUserDataDir,
    fatalStderrLines,
    rendererCrashed,
    pageErrors,
    consoleErrors,
  });
  if (launchError && !failures.some((f) => f.includes(launchError))) {
    failures.unshift(launchError);
  }

  const passed = failures.length === 0;

  if (!passed && page && opts.diagnosticsDir) {
    try {
      mkdirSync(opts.diagnosticsDir, { recursive: true });
      await page.screenshot({ path: join(opts.diagnosticsDir, "failure.png"), timeout: 5_000 });
    } catch {
      // Best-effort screenshot capture.
    }
  }

  // Always clean up Electron, temp dirs, and DMG mount.
  if (electronApp) {
    logStep("closing electron");
    try {
      await withTimeout(electronApp.close(), 5_000, "electronApp.close()");
    } catch {
      // Fall through to PID cleanup.
    }
  }
  logStep(`ensuring pid=${childPid} stopped`);
  await ensureProcessStopped(childPid);
  if (mountDir) logStep(`detaching DMG ${mountDir}`);
  detachDmg(mountDir);
  rmSync(workDir, { recursive: true, force: true });
  logStep("cleanup complete");

  const durationMs = Date.now() - startedAt;
  const summary = {
    passed,
    durationMs,
    app: appBundlePath ? basename(appBundlePath, ".app") : null,
    appVersion: mainMeta?.version ?? null,
    isPackaged: mainMeta?.isPackaged ?? null,
    windowAxeKeys: rendererMeta?.windowAxeKeyCount ?? 0,
    firstScreenVisible: rendererMeta?.firstScreenVisible ?? false,
    ipcProfilesOk: rendererMeta?.ipcProfilesOk ?? false,
    ipcStateOk: rendererMeta?.ipcStateOk ?? false,
    shell: rendererMeta?.shell ?? null,
    failures,
  };

  writeDiagnostics(opts.diagnosticsDir, summary, {
    stdout: stdoutBuf.text(),
    stderr: stderrBuf.text(),
    consoleLines,
  });

  if (opts.summaryFile) {
    const line = passed
      ? `Packaged app smoke: passed (${summary.app} ${summary.appVersion}, isPackaged=${summary.isPackaged}, window.axe=${summary.windowAxeKeys} keys, first screen visible, a shell ran, ${durationMs}ms)\n`
      : `Packaged app smoke: FAILED (${failures.join("; ")})\n`;
    writeFileSync(opts.summaryFile, line, { flag: "a", encoding: "utf8" });
  }

  return summary;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/smoke_packaged_app.mjs (--app <Axe.app> | --dmg <file.dmg>) [--expect-version <ver>] [--timeout-ms <ms>] [--diagnostics-dir <dir>] [--summary-file <file>]",
    );
    process.exit(0);
  }
  const summary = await runPackagedSmoke(opts);
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.passed) {
    for (const f of summary.failures) {
      console.error(`::error::Packaged app smoke: ${f}`);
    }
    process.exit(1);
  }
  process.exit(0);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`::error::Packaged app smoke crashed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    process.exit(1);
  });
}
