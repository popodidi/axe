/**
 * Main: one sandboxed window over the canvas, the `ClientBridge` to the
 * configured server, the draft store, the IPC boundary and the `axe-blob:`
 * protocol that streams blobs with the token attached.
 */
import { join } from "node:path";
import { BrowserWindow, app, ipcMain, net, protocol, session, shell } from "electron";
import WebSocket from "ws";
import { BLOB_SCHEME, CH } from "../shared/ipc";
import { ClientBridge, type WsLike } from "./client/client-bridge";
import { PROFILE_ID, configFromEnv } from "./config";
import { DraftStore } from "./drafts";
import { registerIpc } from "./ipc";
import { WEB_PREFERENCES, csp, isAppUrl } from "./security";

protocol.registerSchemesAsPrivileged([
  { scheme: BLOB_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// Tests and parallel runs keep their state apart.
if (process.env.AXE_DESKTOP_USER_DATA) app.setPath("userData", process.env.AXE_DESKTOP_USER_DATA);

const devServer = process.env.ELECTRON_RENDERER_URL;
const rendererFile = join(import.meta.dirname, "../renderer/index.html");
const appRef = { rendererFile, devServer };

const bridge = new ClientBridge(configFromEnv(), {
  fetch: (input, init) => net.fetch(input as string, init),
  openWs: (url, headers) => new WebSocket(url, { headers }) as unknown as WsLike,
});
let drafts: DraftStore;
let win: BrowserWindow | null = null;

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
  drafts = new DraftStore(join(app.getPath("userData"), "drafts.json"));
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
  registerIpc(ipcMain, {
    bridge,
    drafts,
    profileId: PROFILE_ID,
    app: appRef,
    openExternal: (url) => shell.openExternal(url),
  });
  bridge.onState((s) => win?.webContents.send(CH.state, s));
  bridge.onEvent((e) => win?.webContents.send(CH.event, e));
  createWindow();
  void bridge.start();
  app.on("activate", () => {
    if (!win) createWindow();
  });
});

app.on("before-quit", () => {
  drafts?.flush();
  bridge.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
