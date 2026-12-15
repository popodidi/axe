/**
 * Main: one sandboxed window over the canvas, the profiles (ProfileStore,
 * ProfileActivator: one active at a time), the `ClientBridge` to the active
 * profile's server, the draft store, the IPC boundary and the `axe-blob:`
 * protocol that streams blobs with the token attached, and the
 * `CliInstaller` for the bundled `axe` (`Contents/Resources/bin/axe`).
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { BrowserWindow, app, clipboard, ipcMain, net, protocol, safeStorage, session, shell } from "electron";
import WebSocket from "ws";
import { BLOB_SCHEME, CH } from "../shared/ipc";
import { CliInstaller, loginShellPath, osascriptAdmin } from "./cli/cli-installer";
import { ClientBridge, type WsLike } from "./client/client-bridge";
import { probeServer } from "./client/probe";
import { envProfile } from "./config";
import { DraftStore } from "./drafts";
import { profilesState, registerIpc } from "./ipc";
import { UnmanagedNodeController } from "./node/node-controller";
import { filePointers } from "./profile/pointers";
import { ProfileActivator } from "./profile/profile-activator";
import { ProfileStore } from "./profile/profile-store";
import { memoryBox, safeStorageBox } from "./profile/secrets";
import { WEB_PREFERENCES, csp, isAppUrl } from "./security";
import { AttachServerController, healthy } from "./server/server-controller";

protocol.registerSchemesAsPrivileged([
  { scheme: BLOB_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// Tests and parallel runs keep their state apart.
if (process.env.AXE_DESKTOP_USER_DATA) app.setPath("userData", process.env.AXE_DESKTOP_USER_DATA);

const devServer = process.env.ELECTRON_RENDERER_URL;
const rendererFile = join(import.meta.dirname, "../renderer/index.html");
const appRef = { rendererFile, devServer };

const fetcher: typeof fetch = (input, init) => net.fetch(input as string, init);
// The client starts with no server: the active profile configures it.
const bridge = new ClientBridge(
  { serverUrl: "" },
  { fetch: fetcher, openWs: (url, headers) => new WebSocket(url, { headers }) as unknown as WsLike },
);
// Development and tests: the IPC trace, one JSON line per reply and push.
const traceFile = process.env.AXE_DESKTOP_IPC_TRACE;
const trace = traceFile ? (channel: string, v: unknown) => appendFileSync(traceFile, JSON.stringify({ channel, v }) + "\n", { mode: 0o600 }) : undefined;
let drafts: DraftStore;
let activator: ProfileActivator;
let win: BrowserWindow | null = null;

const send = (channel: string, v: unknown) => {
  trace?.(channel, v);
  win?.webContents.send(channel, v);
};

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 560,
    minHeight: 480,
    show: false,
    backgroundColor: "#181818",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: { ...WEB_PREFERENCES, preload: join(import.meta.dirname, "../preload/index.cjs") },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (e, url) => {
    if (!isAppUrl(url, appRef)) e.preventDefault();
  });
  contents.on("will-attach-webview", (e) => e.preventDefault());
  win.once("ready-to-show", () => win?.show());
  if (devServer) void win.loadURL(devServer);
  else void win.loadFile(rendererFile);
  win.on("closed", () => (win = null));
}

app.whenReady().then(() => {
  const userData = app.getPath("userData");
  drafts = new DraftStore(join(userData, "drafts.json"));
  // AXE_SERVER (development, the Electron end-to-end test): one profile
  // from the environment, kept in memory only.
  // Linux with no keyring (development, CI): an explicit opt-in to
  // Chromium's basic store, shown as weak; without it keys are refused.
  if (process.platform === "linux" && process.env.AXE_DESKTOP_BASIC_KEYSTORE === "1") safeStorage.setUsePlainTextEncryption(true);
  const env = envProfile();
  const store = env
    ? new ProfileStore({ file: null, root: join(userData, "profiles"), box: memoryBox() })
    : new ProfileStore({ file: join(userData, "profiles.json"), root: join(userData, "profiles"), box: safeStorageBox(safeStorage) });
  if (env) store.setActive(store.create(env).id);
  activator = new ProfileActivator({
    store,
    server: new AttachServerController(fetcher),
    node: new UnmanagedNodeController(),
    client: { disconnect: () => bridge.stop(), connect: (cfg) => bridge.configure(cfg) },
    pointers: env ? () => {} : filePointers(join(userData, "active")),
    beforeSwitch: () => drafts.flush(),
  });
  const notify = () => send(CH.profiles, profilesState(store, activator));
  activator.onChange(notify);
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [csp(devServer)] } });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => {
    // The microphone, for push-to-talk; nothing else.
    cb(permission === "media" && isAppUrl(details.requestingUrl, appRef));
  });
  protocol.handle(BLOB_SCHEME, async (req) => {
    const sha = new URL(req.url).pathname.replace(/^\/+/, "");
    if (!/^[0-9a-f]{64}$/.test(sha)) return new Response("bad blob id", { status: 400 });
    try {
      return await bridge.blob(sha, req.headers.get("range"));
    } catch {
      return new Response("unreachable", { status: 502 });
    }
  });
  // The packaged app's own axe (electron-builder.yml extraResources);
  // a development run may name one with AXE_DESKTOP_BUNDLED_AXE.
  const bundled = app.isPackaged ? join(process.resourcesPath, "bin", "axe") : process.env.AXE_DESKTOP_BUNDLED_AXE || null;
  const installer = new CliInstaller({
    bundled,
    home: homedir(),
    // The Electron end-to-end check links into a scratch folder instead.
    systemDir: process.env.AXE_DESKTOP_CLI_SYSTEM_DIR || undefined,
    pathDirs: () => loginShellPath(),
    admin: process.platform === "darwin" ? osascriptAdmin : undefined,
  });
  registerIpc(ipcMain, {
    bridge,
    drafts,
    cli: { installer, profilesRoot: join(userData, "profiles"), copy: (t) => clipboard.writeText(t) },
    profiles: {
      store,
      activator,
      probe: (cfg) => probeServer(cfg, fetcher),
      detectLocal: (listen) => healthy(fetcher, `http://${listen}`),
      reveal: (dir) => shell.showItemInFolder(dir),
      notify,
    },
    app: appRef,
    openExternal: (url) => shell.openExternal(url),
    trace,
  });
  bridge.onState((s) => send(CH.state, s));
  bridge.onEvent((e) => send(CH.event, e));
  createWindow();
  if (store.activeId) void activator.switchTo(store.activeId);
  app.on("activate", () => {
    if (!win) createWindow();
  });
});

app.on("before-quit", () => {
  drafts?.flush();
  if (activator) activator.quit();
  else bridge.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
