/**
 * Main: the sandboxed canvas window, optional widget windows, the profiles (ProfileStore,
 * ProfileActivator: one active at a time), the `ClientBridge` to the active
 * profile's server, the draft store, the IPC boundary and the `axe-blob:`
 * protocol that streams blobs with the token attached, the `CliInstaller`
 * for the bundled `axe` (`Contents/Resources/bin/axe`), the local daemons
 * (`ServerController`, `NodeController` over the launchctl
 * `DaemonSupervisor` on macOS), the menu bar item and the
 * `UpdateService` (Desktop's own updates from GitHub Releases on the
 * channel in `settings.json`).
 *
 * A remote profile's local node enrolls with its own key
 * (`NodeEnroller`); a server whose `min_node_protocol` passes the bundled
 * node's level makes the update banner ask for a Desktop update.
 * `axe-desktop://connect?server=…&pair=…` links (`axe token pair`, the
 * Portal; older ones `&code=…`) open the pairing dialog.
 *
 * The owner's notifications (`NotificationCenter`): macOS banners, the
 * Dock badge and the menu bar's unread rows, heard on the same WebSocket
 * while the window is hidden.
 *
 * Closing the window hides it (the menu bar item stays); Quit Desktop
 * (⌘Q) leaves the local daemons running; Quit Desktop & Stop Local
 * Daemons drains and stops them first.
 */
import { appendFileSync, existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { homedir, hostname, userInfo } from "node:os";
import { BrowserWindow, ClipboardItem, Menu, Notification, app, clipboard, dialog, ipcMain, nativeTheme, net, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences } from "electron";
import WebSocket from "ws";
import { CAP, describeInboxGroup, formatInboxMenuRowLabel, frameCsp, splitInboxGroups } from "@axe-os/client-core";
import { frameShell } from "@axe-os/ui/html-frame";
import appIcon from "../../build/icons/512x512.png?asset";
import axeDark from "../../build/app-icons/axe-dark.png?asset";
import axeLight from "../../build/app-icons/axe-light.png?asset";
import edgeDark from "../../build/app-icons/edge-dark.png?asset";
import edgeLight from "../../build/app-icons/edge-light.png?asset";
import { AxeDataHub } from "@axe-os/data-hub";
import { matchBrowserZoomShortcut, type BrowserEvent } from "../shared/browser";
import { BLOB_SCHEME, CH, HTML_FRAME_SCHEME, type AppKeyEvent, type ChatShortcutEvent, type CloseActivePaneCommand, type NewTabCommand, type SelectTabCommand, type SettingsSection } from "../shared/ipc";
import type { ShortcutName } from "../shared/telemetry-note";
import { matchChatShortcut, matchTabNumberShortcut, type ChatShortcutCommand, type TabNumber } from "../shared/shortcuts";
import { EDGE, STABLE, appIdentity, resolveUserDataPath, runRootsDir, stableAxeCandidates } from "./app-identity";
import { APPEARANCE_CHANGED, DockIcon, systemDark } from "./app-icon";
import { setLocalNetworkApp } from "./local-network";
import { declineImport, edgeHasRun, importDetail, importPlan, runImport } from "./edge-import";
import { AppMenu, updateDialogSpec } from "./app-menu";
import { isChildViewAppKey, isClosePaneShortcut, isNewTabShortcut, isSettingsShortcut, type BeforeInputLike } from "./close-pane-shortcut";
import { CliInstaller, loginShellPath, loginShellAnswer, osascriptAdmin } from "./cli/cli-installer";
import { ClientBridge, type WsLike } from "./client/client-bridge";
import { bridgeTransport } from "./hub/bridge-transport";
import { HubIpcBridge } from "./hub/hub-ipc-bridge";
import { lanFetch } from "./client/lan-fetch";
import { redeemPairing } from "./client/pairing";
import { probeServer } from "./client/probe";
import { envProfile } from "./config";
import { DraftStore } from "./drafts";
import { MAX_UI_STATE_BYTES, ProfileStateStore } from "./profile-state-store";
import { CardsView } from "./cards-view";
import { BrowserViewManager } from "./browser-views";
import { PageClicks, chooser, overSelection, pageMedia, pressSelected, textItems } from "./context-menu";
import { Originals } from "./originals";
import { pictureToPng } from "./picture-png";
import { registerPaneSeal } from "./pane-seal";
import { WidgetWindows } from "./widget-windows";
import { closeFocusedWidget } from "./widget-window-state";
import { isAppKeyInTerminal } from "../shared/terminal";
import { machineId } from "./machine-id";
import { registerTerminalIpc } from "./terminal/terminal-ipc";
import { TerminalManager } from "./terminal/terminal-manager";
import { nodeTransport } from "./terminal/node-transport";
import { failedTransport, localTransport } from "./terminal/transport";
import { WidgetViewManager, type WidgetViewManagerDeps } from "./widget-views";
import { applyNativeTheme, attachWindowChrome, computeWindowState, windowChromeOptions, type WindowChromeHandle } from "./window-chrome";
import { profilesState, registerIpc } from "./ipc";
import { RcHost } from "./rc/rc-host";
import { captureScopedScreenshot, type MeasuredScreenshotTarget } from "./rc/rc-screenshot";
import { RcUiChannel } from "./rc/rc-ui-channel";
import { windowControl } from "./rc/window-control";
import { WINDOW_MIN } from "../shared/app-rc";
import { RC_FEATURES, RC_LEVEL } from "../shared/rc";
import { NodeController, nodeSkew } from "./node/node-controller";
import { NodeEnroller } from "./node/node-enroller";
import type { StopHow } from "./profile/parts";
import { FirstRun } from "./profile/first-run";
import { filePointers } from "./profile/pointers";
import { ProfileActivator, type DrainAction, type DrainQuestion } from "./profile/profile-activator";
import { ProfileStore } from "./profile/profile-store";
import { memoryBox, safeStorageBox } from "./profile/secrets";
import { SPELLCHECK, WEB_PREFERENCES, csp, externalRefusal, htmlFrameNonce, isAppUrl } from "./security";
import { ServerController, healthy } from "./server/server-controller";
import { AppSettingsStore } from "./settings";
import { coreVersion, type BaseEnv } from "./supervisor/daemon-files";
import type { DaemonSupervisor } from "./supervisor/daemon-supervisor";
import { LaunchctlSupervisor } from "./supervisor/launchctl-supervisor";
import { NotificationCenter, TOP_ROWS } from "./notify/notification-center";
import { OpenTargets } from "./notify/open-target";
import { enableDefaults, muteUntil, notificationOffer } from "./notify/offer";
import { Telemetry } from "./telemetry";
import { DESTINATION } from "./telemetry/config";
import { AppTray } from "./tray/app-tray";
import { trayUnreadCount } from "./tray/tray-menu";
import { readBuildInfo, updateMode } from "./updater/build-info";
import { localSchema } from "./updater/local-schema";
import { NewestVersion } from "./updater/newest-version";
import { ReleaseFeed } from "./updater/release-feed";
import { electronSignedUpdater } from "./updater/signed-updater";
import { UpdateService, type SignedUpdater } from "./updater/update-service";
import { ServerRanges } from "./updater/server-ranges";
import type { UpdateState } from "../shared/updates";
import type { AppGate } from "../shared/desktop-compat";
import { PARAKEET } from "../shared/stt";
import { Parakeet } from "./voice/parakeet";
import { LocalStt, Transcriber } from "./voice/transcriber";
import type { CliStatus } from "../shared/cli";
import { pairingLink, type PairingRequest } from "../shared/profiles";

protocol.registerSchemesAsPrivileged([
  { scheme: BLOB_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  { scheme: "axe-widget", privileges: { standard: true, secure: true } },
  // Not `secure`: a page may show http: pictures, as on the web.
  { scheme: HTML_FRAME_SCHEME, privileges: { standard: true } },
]);

// Axe or Axe Edge (app-identity.ts): side by side, nothing shared.
const build = readBuildInfo(app.getAppPath());
const id = appIdentity({ env: process.env.AXE_DESKTOP_EDGE, build: build.app });
// macOS asks Local Network permission per app: connection errors name this one.
setLocalNetworkApp(id.name);
// Before the main loop names the Keychain item after the app: Axe keeps
// `axe-desktop Safe Storage` across the rename to Axe.app, Axe Edge gets
// `Axe Edge Safe Storage`.
if (app.isPackaged && app.getName() !== id.keychainName) app.setName(id.keychainName);
// Tests and parallel runs keep their state apart; packaged builds use the
// app's own folder (Axe keeps the `Axe Desktop` one: profiles and settings
// stay intact).
const userDataOverride = resolveUserDataPath({
  envUserData: process.env.AXE_DESKTOP_USER_DATA,
  isPackaged: app.isPackaged,
  appDataDir: app.getPath("appData"),
  id,
});
if (userDataOverride) app.setPath("userData", userDataOverride);

// What the app does, in a local log (telemetry/): from here on, so the start is in it.
const telemetry = new Telemetry({
  info: { version: app.getVersion(), commit: build.commit, edge: id.kind === "edge", released: app.isPackaged && id.kind !== "edge" },
  env: process.env,
  home: homedir(),
  destination: app.isPackaged ? DESTINATION : "",
  shellDoNotTrack: () => loginShellAnswer("DO_NOT_TRACK"),
  relay: (batch) => bridge.relayTelemetry(batch),
  privacy: {
    server: async (activity) => {
      const r = await bridge.request<{ max?: unknown; activity?: unknown }>("GET", `/api/telemetry${activity ? "?activity=1" : ""}`, undefined, AbortSignal.timeout(2500));
      if (r.ok) return r.value;
      // An older server has no such thing.
      if (r.status === 404 || r.status === 405) return null;
      throw new Error(r.error);
    },
    profiles: () => profilesNow(),
    names: () => namesToHide(),
    blob: async (sha256) => {
      const r = await bridge.blob(sha256, "bytes=0-65535");
      if (!r.ok) throw new Error("the draft could not be loaded");
      return (await r.text()).slice(0, 65_536);
    },
    screenshot: async () => {
      if (!win || win.isDestroyed()) return null;
      const image = await win.webContents.capturePage();
      const { width } = image.getSize();
      return width ? (width > 1600 ? image.resize({ width: 1600 }) : image).toJPEG(80) : null;
    },
    openUrl: (url) => shell.openExternal(url),
    openFolder: async (path) => {
      const failed = await shell.openPath(path);
      if (failed) throw new Error(failed);
    },
    osVersion: () => process.getSystemVersion(),
  },
});
/** The profiles, once they are read. */
let profilesNow: () => { active: string | null; all: string[]; names: string[] } | null = () => null;
/** What a problem report hides: the names of the user, this Mac, the servers, bots, chats, nodes and repositories. */
async function namesToHide(): Promise<{ names: string[]; all: boolean }> {
  const { host } = bridge.state;
  const here = [userInfo().username, hostname(), hostname().split(".")[0], host ?? "", (host ?? "").split(":")[0], ...(profilesNow()?.names ?? [])];
  const signal = AbortSignal.timeout(2500);
  const [bots, chats, nodes, repos] = await Promise.all([bridge.listBots(signal), bridge.listChats(signal), bridge.listNodes(signal), bridge.request<unknown>("GET", "/api/repos", undefined, signal)]);
  const named = (v: unknown): string[] => {
    const all = Array.isArray(v) ? v : ((v as { repos?: unknown } | null)?.repos ?? []);
    return (Array.isArray(all) ? all : []).flatMap((x: { name?: unknown; title?: unknown }) => [x?.name, x?.title].filter((n): n is string => typeof n === "string"));
  };
  const lists = [bots, chats, nodes, repos];
  // An older server has no list of repositories.
  const all = lists.every((r) => r.ok || r.status === 404);
  return { all, names: [...here, ...lists.flatMap((r) => (r.ok ? named(r.value) : []))].flatMap((n) => [n, n.replace(/^node:/, "")]) };
}
telemetry.watchApp(
  app,
  (contents) => {
    if (win && !win.isDestroyed() && (contents === win.webContents || cardsView?.isContents(contents))) return "app";
    if (browserViews?.isPaneContents(contents)) return "browser";
    if (widgetViews?.isPaneContents(contents)) return "widget";
    for (const entry of widgetWindows?.entries.values() ?? []) {
      if (entry.win.webContents === contents || entry.views.isPaneContents(contents)) return "widget";
    }
    return "unknown";
  },
  () => (win && !win.isDestroyed() && win.isFocused() ? win : null),
);

const devServer = process.env.ELECTRON_RENDERER_URL;
const rendererFile = join(import.meta.dirname, "../renderer/index.html");
const appRef = { rendererFile, devServer };

// Axe servers, a LAN one too: Chromium's stack, then Main's (lan-fetch.ts).
const fetcher = lanFetch((input, init) => net.fetch(input as string, init), globalThis.fetch, (msg) => console.warn(`axe-desktop: ${msg}`));
// Which servers this app connects to (desktop-compat.ts): Axe Edge to a
// stable one only on its own protocol; Axe only inside a server's
// desktop_compat, checked where updates are (an installed app, or one
// pointed at a test feed with AXE_DESKTOP_UPDATE_API).
const appGate: AppGate = { kind: id.kind, version: app.isPackaged || process.env.AXE_DESKTOP_UPDATE_API ? app.getVersion() : null };
// The client starts with no server: the active profile configures it.
const bridge = new ClientBridge(
  { serverUrl: "" },
  { fetch: fetcher, openWs: (url, headers) => new WebSocket(url, { headers }) as unknown as WsLike, clientVersion: app.getVersion(), app: appGate, machineId: machineId() },
);
// Development and tests: the IPC trace, one JSON line per reply and push.
const traceFile = process.env.AXE_DESKTOP_IPC_TRACE;
const trace = traceFile ? (channel: string, v: unknown) => appendFileSync(traceFile, JSON.stringify({ channel, v }) + "\n", { mode: 0o600 }) : undefined;
let drafts: DraftStore;
let workspaces: ProfileStateStore;
let uiStates: ProfileStateStore;
let layouts: ProfileStateStore;
let browserViews: BrowserViewManager;
let widgetWindows: WidgetWindows;
let widgetViews: WidgetViewManager;
let terminals: TerminalManager | undefined;
/** A key for the shell that has the keyboard in this window. */
const shellKey = (sender: number, input: BeforeInputLike) => !!terminals?.hasKeyboard(sender) && !isAppKeyInTerminal(input, process.platform === "darwin");
let activator: ProfileActivator;
let hub: AxeDataHub;
let hubBridge: HubIpcBridge;
let trayHubUnsub: (() => void) | null = null;
let trayInboxUnsub: (() => void) | null = null;
let resumeMain: (() => void) | undefined;
let win: BrowserWindow | null = null;
let cardsView: CardsView | null = null;
let windowChrome: WindowChromeHandle | null = null;
let appMenu: AppMenu | null = null;
let tray: AppTray | null = null;
let localStt: LocalStt | undefined;
let parakeet: Parakeet | undefined;
let onCloseActivePaneShortcut: (() => void) | null = null;
let onNewTabShortcut: (() => void) | null = null;
let onCardAppKey: ((input: BeforeInputLike) => void) | null = null;
let onSettingsShortcut: (() => void) | null = null;
let onChatShortcut: ((command: ChatShortcutCommand) => void) | null = null;
/** The window was resized, or went in or out of full screen. */
let onWindowMoved: (() => void) | null = null;
let onSelectTabShortcut: ((tab: TabNumber) => void) | null = null;
/** Set once Desktop is really quitting: closing the window then closes it. */
let quitting = false;

const DRAIN_BUTTONS: Record<DrainAction, [string, string]> = {
  switch: ["Drain & Switch", "Force Switch"],
  restart: ["Drain & Restart", "Force Restart"],
  stop: ["Drain & Stop", "Force Stop"],
  quit: ["Drain & Quit", "Force Quit"],
};

/** The Drain / Force / Cancel question (axe-desktop-app.md §3.6 step 1). */
async function confirmDrain(q: DrainQuestion): Promise<StopHow | "cancel"> {
  hooks?.asked.push(q);
  if (hooks?.drainAnswer) return hooks.drainAnswer;
  const runs = `${q.runs} active run${q.runs === 1 ? "" : "s"}`;
  const [drain, force] = DRAIN_BUTTONS[q.action];
  const opts = {
    type: "question" as const,
    message: `Profile “${q.profile}” has ${runs} on its local node`,
    detail: "Drain lets them finish first (the node takes no new work meanwhile). Force stops them now.",
    buttons: [drain, force, "Cancel"],
    defaultId: 0,
    cancelId: 2,
  };
  const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return response === 0 ? "drain" : response === 1 ? "force" : "cancel";
}

/** The macOS end-to-end check's handle on Main (`AXE_DESKTOP_TEST_HOOKS=1`). */
type Hooks = { drainAnswer?: StopHow | "cancel"; asked: DrainQuestion[]; appMenu?: AppMenu | null; tray?: AppTray | null; badgeCount?: number; activator?: ProfileActivator; updates?: UpdateService; notifications?: NotificationCenter; browserViews?: BrowserViewManager; widgetViews?: WidgetViewManager };
const hooks: Hooks | null = process.env.AXE_DESKTOP_TEST_HOOKS === "1" ? { asked: [] } : null;
if (hooks) (globalThis as { __axeDesktop?: Hooks }).__axeDesktop = hooks;

/** A system menu at the pointer, or at a point of the window (asked for with the keyboard). */
function popup(template: Electron.MenuItemConstructorOptions[], closed?: () => void, at?: [x: number, y: number]) {
  const window = BrowserWindow.getFocusedWindow() ?? win;
  if (window) Menu.buildFromTemplate(template).popup({ window, callback: closed, ...(at && { x: at[0], y: at[1], sourceType: "keyboard" as const }) });
  else closed?.();
}
/** Copy image and Save as (originals.ts). */
const originals = new Originals({
  blob: (sha256, range) => bridge.blob(sha256, range),
  blobMeta: (sha256) => bridge.getBlobMeta(sha256),
  doc: (path, version) => bridge.getDoc(path, version),
  toPng: pictureToPng,
  writeImage: (png) => clipboard.write([new ClipboardItem({ "image/png": new Blob([png as Uint8Array<ArrayBuffer>], { type: "image/png" }) })]),
  pickFile: async (name) => {
    const window = BrowserWindow.getFocusedWindow() ?? win;
    const r = window ? await dialog.showSaveDialog(window, { defaultPath: name }) : await dialog.showSaveDialog({ defaultPath: name });
    return r.canceled || !r.filePath ? null : r.filePath;
  },
});
const pageClicks = new PageClicks();
const mac = process.platform === "darwin";
// Right-click, in every page the app shows (context-menu.ts).
app.on("web-contents-created", (_e, wc) =>
  wc.on("context-menu", (_event, p) => {
    // The app's own links ask for their menu (`linkMenu`): these are a web page's, or a store widget's.
    const pane = browserViews?.isPaneContents(wc);
    // A stored HTML page: its frame asks for the menu of a picture, with the link around it.
    if (!pane && p.mediaType !== "none" && p.frame && htmlFrameNonce(p.frame.url)) return pageClicks.put(wc.id, pageMedia(p));
    const items = pane
      ? browserViews.pageItems(wc, p)
      : /^https?:/i.test(p.linkURL)
        ? [{ id: "copy", label: "Copy link", click: () => clipboard.writeText(p.linkURL) }]
        : [];
    // Text selected elsewhere is not what a picture's menu is about.
    const about = p.mediaType === "none" || p.isEditable || overSelection(p);
    const text = about && !(pane && pressSelected(p, mac)) ? textItems(wc, p, { mac, shell: !!terminals?.hasKeyboard(wc.id) }) : [];
    if (items.length && text.length) text.push({ type: "separator" });
    if (items.length || text.length) popup([...text, ...items]);
  }),
);

function showWindow() {
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    resumeMain?.();
    win.focus();
  }
}

const send = (channel: string, v: unknown) => {
  trace?.(channel, v);
  if (win && !win.isDestroyed()) win.webContents.send(channel, v);
};

/** The `axe-desktop://connect` link waiting for the user (one at a time:
 * a newer link replaces it). macOS hands links over with `open-url`, also
 * before the app is ready; elsewhere they come as an argument. */
let pairing: PairingRequest | null = null;
function takeLink(url: string) {
  // `axe-desktop://open` (Axe Edge's "Open in Axe"): just the window.
  if (url === `${id.scheme}://open`) return app.isReady() ? showWindow() : undefined;
  const p = pairingLink(url);
  if (!p) return console.warn("axe-desktop: ignored a link that is not axe-desktop://connect?server=…&code=…");
  pairing = p;
  send(CH.pairing, p);
  if (app.isReady()) showWindow();
}
app.on("open-url", (e, url) => {
  e.preventDefault();
  takeLink(url);
});
// Packaged: Info.plist names the scheme (electron-builder.yml protocols).
if (app.isPackaged) app.setAsDefaultProtocolClient(id.scheme);
for (const a of process.argv.slice(1)) if (a.startsWith(`${id.scheme}:`)) takeLink(a);

function createWindow() {
  win = new BrowserWindow({
    title: id.name,
    width: 1280,
    height: 860,
    minWidth: WINDOW_MIN.width,
    minHeight: WINDOW_MIN.height,
    show: false,
    // Linux and Windows take the window's icon from here (taskbar, window
    // switcher); macOS from the bundle's icon.icns (scripts/make_icons.mjs).
    ...(process.platform === "darwin" ? {} : { icon: appIcon }),
    ...windowChromeOptions(process.platform, nativeTheme.shouldUseDarkColors),
    webPreferences: { ...WEB_PREFERENCES, spellcheck: SPELLCHECK, preload: join(import.meta.dirname, "../preload/index.cjs") },
  });
  telemetry.watchWindow(win);
  windowChrome = attachWindowChrome(win, {
    platform: process.platform,
    onChange: (state) => {
      send(CH.windowState, state);
      onWindowMoved?.();
    },
  });
  win.on("resize", () => onWindowMoved?.());
  const contents = win.webContents;
  const cards = new CardsView(win, {
    // Focus in a card is focus in the window: the same keys.
    onContents: (c) => c.on("before-input-event", (e, input) => {
      if (isChildViewAppKey(input)) {
        e.preventDefault();
        onCardAppKey?.(input);
      } else onWindowKey(e, input);
    }),
    onFocusedViewHidden: () => {
      if (win && !win.isDestroyed() && win.isFocused()) win.webContents.focus();
    },
  });
  cardsView = cards;
  contents.setWindowOpenHandler((details) => cards.open(details));
  contents.on("will-navigate", (e, url) => {
    if (!isAppUrl(url, appRef)) e.preventDefault();
  });
  // The only frames are stored HTML pages (canvas/html-host.ts), and they stay there.
  contents.on("will-frame-navigate", (e) => {
    if (!e.isMainFrame && !htmlFrameNonce(e.url)) e.preventDefault();
  });
  contents.on("will-attach-webview", (e) => e.preventDefault());
  const onWindowKey = (e: Electron.Event, input: Electron.Input) => {
    if (shellKey(contents.id, input)) return;
    if (isClosePaneShortcut(input)) {
      e.preventDefault();
      if (!input.isAutoRepeat) onCloseActivePaneShortcut?.();
      return;
    }
    if (isNewTabShortcut(input)) {
      e.preventDefault();
      if (!input.isAutoRepeat) onNewTabShortcut?.();
      return;
    }
    if (isSettingsShortcut(input)) {
      e.preventDefault();
      if (!input.isAutoRepeat) onSettingsShortcut?.();
      return;
    }
    if (input.type === "keyDown") {
      const tab = matchTabNumberShortcut(input);
      if (tab) {
        e.preventDefault();
        if (!input.isAutoRepeat) onSelectTabShortcut?.(tab);
        return;
      }
      const chatCmd = matchChatShortcut(input);
      if (chatCmd) {
        e.preventDefault();
        if (!input.isAutoRepeat) onChatShortcut?.(chatCmd);
        return;
      }
    }
    const zoomAction = matchBrowserZoomShortcut(input, process.platform === "darwin");
    if (zoomAction) {
      e.preventDefault();
      if (zoomAction !== "reset" || !input.isAutoRepeat) {
        telemetry.shortcut(`zoom_${zoomAction}`, "app");
        send(CH.browserEvent, { type: "zoom_shortcut", action: zoomAction } satisfies BrowserEvent);
      }
    }
  };
  contents.on("before-input-event", onWindowKey);
  win.once("ready-to-show", () => {
    win?.show();
    resumeMain?.();
  });
  if (devServer) void win.loadURL(devServer);
  else void win.loadFile(rendererFile);
  // On macOS closing the window hides it: the menu bar item stays.
  win.on("close", (e) => {
    if (process.platform === "darwin" && !quitting) {
      e.preventDefault();
      win?.hide();
      send(CH.windowClosed, null);
    }
  });
  win.on("closed", () => {
    // First: tearing the views down emits events, and the window is already
    // destroyed (Restart to install closes it before the app quits).
    win = null;
    widgetWindows?.mainClosed();
    resumeMain = undefined;
    cardsView = null;
    windowChrome = null;
    browserViews?.attachWindow(null);
    browserViews?.destroyAll();
    widgetViews?.attachWindow(null);
    widgetViews?.destroyAll();
  });
  // Back at the window: a chat socket that died meanwhile is found now.
  win.on("focus", () => hub?.setForeground(true));
  resumeMain = hubBridge.attachWindow(contents.id, win);
  browserViews?.attachWindow(cards.host);
  widgetViews?.attachWindow(cards.host);
}

app.whenReady().then(async () => {
  // After a sleep or a lock the chat socket may be half-open: probe it.
  powerMonitor.on("resume", () => hub?.setForeground(true));
  powerMonitor.on("unlock-screen", () => hub?.setForeground(true));
  const userData = app.getPath("userData");
  drafts = new DraftStore(join(userData, "drafts.json"));
  workspaces = new ProfileStateStore(join(userData, "workspaces.json"));
  uiStates = new ProfileStateStore(join(userData, "ui-state.json"), MAX_UI_STATE_BYTES);
  layouts = new ProfileStateStore(join(userData, "layouts.json"));
  hub = new AxeDataHub({ transport: bridgeTransport(bridge), link: bridge, pauseInBackground: false, connected: false });
  hub.subscribeSync((s) => send(CH.syncState, s));
  hubBridge = new HubIpcBridge({
    hub,
    trace,
    onSuspended: (ownerId, hidden) => {
      if (win && !win.isDestroyed() && win.webContents.id === ownerId) widgetViews?.setWindowHidden(hidden);
      else widgetWindows?.entries.get(ownerId)?.views.setWindowHidden(hidden);
    },
  });
  // AXE_SERVER (development, the Electron end-to-end test): one profile
  // from the environment, kept in memory only.
  // Linux with no keyring (development, CI): an explicit opt-in to
  // Chromium's basic store, shown as weak; without it keys are refused.
  if (process.platform === "linux" && process.env.AXE_DESKTOP_BASIC_KEYSTORE === "1") safeStorage.setUsePlainTextEncryption(true);
  const env = envProfile();
  // Axe Edge's first launch: the profiles of the edge build of Axe used
  // before (edge-import.ts). AXE_DESKTOP_IMPORT_FROM: Axe's folder (tests).
  const plan = id.kind === "edge" && !env ? importPlan({ from: process.env.AXE_DESKTOP_IMPORT_FROM || join(app.getPath("appData"), STABLE.userDataDir), to: userData }) : null;
  if (plan) {
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: "Import profiles from Axe?",
      detail: importDetail(plan),
      buttons: ["Import", "Start Fresh"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) runImport(plan);
    else declineImport(plan);
  }
  const store = env
    ? new ProfileStore({ file: null, root: join(userData, "profiles"), box: memoryBox(), listen: id.listen })
    : new ProfileStore({ file: join(userData, "profiles.json"), root: join(userData, "profiles"), box: safeStorageBox(safeStorage), listen: id.listen });
  if (env) store.setActive(store.create(env).id);
  // Axe Edge follows edge only (shown in Settings as set, like AXE_DESKTOP_CHANNEL).
  const settings = new AppSettingsStore(env ? null : join(userData, "settings.json"), {
    env: id.kind === "edge" ? { ...process.env, AXE_DESKTOP_CHANNEL: "edge" } : process.env,
    edge: id.kind === "edge",
  });
  const syncNativeTheme = () => {
    const dark = applyNativeTheme(nativeTheme, settings.app.theme);
    windowChrome?.syncTheme(dark);
  };
  syncNativeTheme();
  nativeTheme.on("updated", () => windowChrome?.syncTheme(nativeTheme.shouldUseDarkColors));
  const dockArt = id.kind === "edge" ? { light: edgeLight, dark: edgeDark } : { light: axeLight, dark: axeDark };
  const dockIcon =
    process.platform === "darwin"
      ? new DockIcon({
          kind: id.kind,
          choice: () => settings.app.appIcon,
          systemDark: () => systemDark(systemPreferences),
          // null (not in Electron's types) gives the Dock tile back to the bundle's icon.
          show: (tone) => app.dock?.setIcon(tone ? dockArt[tone] : (null as unknown as string)),
        })
      : null;
  dockIcon?.sync();
  if (dockIcon) systemPreferences.subscribeNotification(APPEARANCE_CHANGED, () => dockIcon.sync());
  // What the window shows (setViewing): banners stay quiet for it while focused.
  let viewing: number[] = [];
  const currentProfileId = () => activator?.state.activeId ?? store.activeId ?? null;
  profilesNow = () => ({ active: currentProfileId(), all: store.list().map((p) => p.id), names: store.list().map((p) => p.name) });
  const openTargets = new OpenTargets({
    profileId: () => currentProfileId(),
    connected: () => bridge.state.status === "connected",
    showWindow,
    nudge: () => send(CH.openTarget, null),
  });
  const showAndSend = (channel: string, value: unknown) => {
    const fresh = !win;
    showWindow();
    if (fresh || win?.webContents.isLoading()) win?.webContents.once("did-finish-load", () => send(channel, value));
    else send(channel, value);
  };
  const openSettings = (section: SettingsSection | null) => showAndSend(CH.openSettings, section);
  let notificationsChanged = () => {};
  const center = new NotificationCenter({
    prefs: () => settings.app.notifications,
    now: Date.now,
    show: (b, onClick) => {
      if (!Notification.isSupported()) return null;
      const n = new Notification({ title: b.title, body: b.body, silent: b.silent });
      n.on("click", onClick);
      n.show();
      return { close: () => n.close() };
    },
    viewing: () => (win && win.isVisible() && win.isFocused() ? viewing : []),
    unread: () => bridge.unreadNotifications(),
    read: (id) => bridge.readNotification(id),
    readGroup: (group, upto) =>
      bridge.state.capabilities.includes(CAP.inbox)
        ? hub.action({ type: "readInbox", group, upto })
        : Promise.resolve({ ok: false, status: 404, error: "inbox unsupported" }),
    open: (t) => openTargets.open(t),
    changed: () => notificationsChanged(),
  });
  if (hooks) hooks.notifications = center;
  // The packaged app's own axe (electron-builder.common.yml extraResources);
  // a development run may name one with AXE_DESKTOP_BUNDLED_AXE.
  const bundled = app.isPackaged ? join(process.resourcesPath, "bin", "axe") : process.env.AXE_DESKTOP_BUNDLED_AXE || null;
  const axe = bundled && existsSync(bundled) ? bundled : null;
  // Local daemons run under launchd on macOS (v1); elsewhere, and with
  // AXE_DESKTOP_SUPERVISOR=none, a local profile only attaches.
  const supervisor: DaemonSupervisor | null =
    process.platform === "darwin" && axe && process.env.AXE_DESKTOP_SUPERVISOR !== "none"
      ? new LaunchctlSupervisor({ uid: process.getuid!(), agentsDir: join(homedir(), "Library", "LaunchAgents"), prefix: id.labelPrefix, bundleId: id.bundleId })
      : null;
  let core: Promise<string> | null = null;
  const coreOf = () => (core ??= axe ? coreVersion(axe) : Promise.resolve("unknown"));
  let daemonEnv: Promise<BaseEnv> | null = null;
  // The login shell's PATH (an app started from the Finder has only the
  // system's), with the bundled axe first: what the node's runs call.
  const envOf = () =>
    (daemonEnv ??= loginShellPath().then((dirs) => ({ HOME: homedir(), PATH: [...(axe ? [dirname(axe)] : []), ...dirs.filter((d) => d !== (axe && dirname(axe)))].join(delimiter) })));
  const servers = new ServerController({ fetch: fetcher, supervisor, axe, core: coreOf, env: envOf });
  // launchd runs the node under the app's own executable, so macOS Local
  // Network privacy applies the app's permission to it (task 4199).
  const nodes = new NodeController({ supervisor, axe, core: coreOf, env: envOf, runRoots: runRootsDir({ home: homedir(), userData, appDataDir: app.getPath("appData"), id }), host: supervisor ? process.execPath : null });
  const enroller = new NodeEnroller({ store, axe, env: envOf, fetch: (u, init) => fetcher(u, init) });
  activator = new ProfileActivator({
    store,
    server: servers,
    node: nodes,
    client: {
      disconnect: () => {
        center.reset();
        // Evicted: panes still on the canvas mount fresh views on the new connection.
        browserViews?.destroyAll(true);
        widgetViews?.destroyAll(true);
        hub.setConnected(false);
        hub.reset();
        bridge.stop();
      },
      connect: (cfg) => {
        center.reset();
        browserViews?.setActiveProfile(activator.state.activeId ?? store.activeId ?? null);
        hub.setConnected(false);
        hub.reset();
        return bridge.configure(cfg);
      },
    },
    pointers: env ? () => {} : filePointers(join(userData, "active")),
    beforeSwitch: () => drafts.flush(),
    confirmDrain,
    enroll: enroller,
  });
  if (hooks) hooks.activator = activator;
  // Desktop's own updates (§3.7). Tests point a development build at a
  // fake feed with AXE_DESKTOP_UPDATE_API (prompt only).
  const feedApi = process.env.AXE_DESKTOP_UPDATE_API || undefined;
  let mode = updateMode({ packaged: app.isPackaged, platform: process.platform, signed: build.signed, feedOverride: !!feedApi });
  let signedUpdater: SignedUpdater | undefined;
  if (mode === "signed") {
    // Without its updater a signed build still prompts (Download DMG).
    signedUpdater = await electronSignedUpdater((line) => console.log(`[updater] ${line}`)).catch((e: unknown) => {
      console.error(`[updater] electron-updater did not load: ${String(e)}`);
      return undefined;
    });
    if (!signedUpdater) mode = "unsigned";
  }
  // Each profile's server range, for the updater (server-ranges.ts).
  const ranges = new ServerRanges(env ? null : join(userData, "server-ranges.json"));
  // The app is the channel: Axe follows releases, Axe Edge edge.
  // AXE_DESKTOP_CHANNEL picks one in a development run.
  const channel = id.kind === "edge" ? "edge" : (!app.isPackaged && settings.envChannel) || "beta";
  const updates = new UpdateService({
    mode,
    current: app.getVersion(),
    channel,
    // Axe, for someone who chose Edge: edge builds now ship as Axe Edge,
    // until Axe Edge has run on this Mac.
    toAxeEdge:
      id.kind === "stable"
        ? () => (settings.chosenChannel === "edge" || channel === "edge") && !edgeHasRun(join(app.getPath("appData"), EDGE.userDataDir))
        : undefined,
    servers: () => ranges.view(currentProfileId(), (pid) => store.get(pid)?.name),
    feed: new ReleaseFeed({ app: id.kind, fetch: fetcher, now: Date.now, api: feedApi }),
    newestVersion: new NewestVersion({ host: () => telemetry.updateHost(), now: Date.now }),
    localSchema: () => localSchema(store.list().flatMap((p) => (p.server.mode === "local" ? [join(p.server.dir, "axe.db")] : [])), build.schema),
    updater: signedUpdater,
    openExternal: (url) => shell.openExternal(url),
    beforeInstall: () => (quitting = true),
    onFailed: (version, error, count) => {
      console.error(`[updater] ${version} did not download (${count} in a row): ${String(error)}`);
      // One update that does not download is one problem, however often Axe tries.
      if (count === 1) telemetry.upgradeFailed(version);
    },
  });
  if (hooks) hooks.updates = updates;
  let manualUpdateDialog: Promise<void> | null = null;
  const showUpdateFallbackDialog = async (state: UpdateState): Promise<void> => {
    const spec = updateDialogSpec(state);
    const opts = {
      type: spec.type,
      message: spec.message,
      ...(spec.detail ? { detail: spec.detail } : {}),
      buttons: spec.buttons,
      defaultId: spec.defaultId,
      cancelId: spec.cancelId,
    };
    const { response } = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (response !== 0) return;
    if (spec.action === "download") void updates.download().catch(() => {});
    else if (spec.action === "retry") await showUpdateFallbackDialog(await updates.check());
    else if (spec.action === "install") {
      try {
        updates.install();
      } catch {
        // Nothing ready.
      }
    }
  };
  const checkUpdatesFromMenu = () => {
    if (store.list().length > 0) {
      openSettings("updates");
      void updates.check();
      return;
    }
    showWindow();
    if (manualUpdateDialog) return;
    const p = updates
      .check()
      .then((s) => showUpdateFallbackDialog(s))
      .catch(() => {})
      .finally(() => {
        if (manualUpdateDialog === p) manualUpdateDialog = null;
      });
    manualUpdateDialog = p;
  };
  // Settings on the section shown last (menu item, Cmd/Ctrl+,). Without a
  // profile there is no Settings yet: the window shows the profile setup.
  const openLastSettings = () => {
    if (store.list().length === 0) return showWindow();
    openSettings(null);
    // A focused web or widget pane would keep the keyboard.
    win?.webContents.focus();
  };
  onSettingsShortcut = openLastSettings;
  const dispatchCloseActivePane = (source: CloseActivePaneCommand["source"], targetPaneId?: string) => {
    if (widgetWindows && closeFocusedWidget(widgetWindows.entries.values(), BrowserWindow.getFocusedWindow())) return;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    if (source !== "menu") pressed("close_pane");
    const activeProfileId = activator.state.activeId ?? store.activeId ?? null;
    const resolvedTarget =
      targetPaneId ??
      browserViews?.getFocusedPaneId() ??
      widgetViews?.getFocusedPaneId() ??
      undefined;
    send(CH.closeActivePane, {
      source,
      profileId: activeProfileId,
      ...(resolvedTarget ? { targetPaneId: resolvedTarget } : {}),
    } satisfies CloseActivePaneCommand);
  };
  // A shortcut Main acts on, and which of the window's views had the keyboard.
  const pressed = (shortcut: ShortcutName) =>
    telemetry.shortcut(shortcut, browserViews?.getFocusedPaneId() ? "browser" : widgetViews?.getFocusedPaneId() ? "widget" : "app");
  onCloseActivePaneShortcut = () => dispatchCloseActivePane("shortcut");
  const dispatchNewTab = (source: NewTabCommand["source"]) => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    if (source !== "menu") pressed("new_tab");
    const activeProfileId = activator.state.activeId ?? store.activeId ?? null;
    send(CH.newTab, {
      source,
      profileId: activeProfileId,
    } satisfies NewTabCommand);
  };
  onNewTabShortcut = () => dispatchNewTab("shortcut");
  const dispatchChatShortcut = (command: ChatShortcutCommand, source: ChatShortcutEvent["source"]) => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    pressed(command);
    send(CH.chatShortcut, { command, source } satisfies ChatShortcutEvent);
  };
  onChatShortcut = (command) => dispatchChatShortcut(command, "shortcut");
  const dispatchSelectTab = (tab: TabNumber, source: SelectTabCommand["source"]) => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    pressed("select_tab");
    const profileId = activator.state.activeId ?? store.activeId ?? null;
    send(CH.selectTab, { tab, source, profileId } satisfies SelectTabCommand);
  };
  onSelectTabShortcut = (tab) => dispatchSelectTab(tab, "shortcut");
  const focusMainIfActive = () => {
    if (win && !win.isDestroyed() && win.isFocused()) {
      win.webContents.focus();
    }
  };
  // An app chord from a focused child view (task 4282): the renderer replays
  // it as a window keydown. ⌘K's palette types in the host, so the host takes
  // keyboard focus first; held pane focus/resize arrows repeat, the rest not.
  const dispatchAppKey = (input: BeforeInputLike) => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    const arrow = input.key.startsWith("Arrow");
    if (input.isAutoRepeat && !arrow) return;
    if (isSettingsShortcut(input)) return openLastSettings();
    if (!arrow) focusMainIfActive();
    send(CH.appKey, {
      key: input.key,
      code: input.code ?? "",
      meta: input.meta,
      control: input.control,
      shift: input.shift,
      alt: input.alt,
      repeat: !!input.isAutoRepeat,
    } satisfies AppKeyEvent);
  };
  onCardAppKey = dispatchAppKey;
  const updateAppMenu = () => {
    appMenu?.update({
      appName: id.name,
      update: updates.state,
    });
  };
  if (process.platform === "darwin" || process.env.AXE_DESKTOP_APP_MENU === "1") {
    appMenu = new AppMenu({
      checkUpdates: checkUpdatesFromMenu,
      openSettings: openLastSettings,
      newTab: (source = "menu") => dispatchNewTab(source),
      closeActivePane: (source = "menu") => dispatchCloseActivePane(source),
      closeWindow: () => {
        const focused = BrowserWindow.getFocusedWindow() ?? win;
        if (focused && !focused.isDestroyed()) focused.close();
      },
      reportProblem: () => showAndSend(CH.report, null),
    });
    if (hooks) hooks.appMenu = appMenu;
    updateAppMenu();
  }
  let cli: CliStatus | null = null;
  const inboxTrayView = () => {
    const connected = bridge.state.status === "connected";
    if (!connected || bridge.state.principal !== "owner" || !bridge.state.capabilities.includes(CAP.inbox)) return undefined;
    const snap = hub.snapshot({ kind: "inbox.list" });
    if (snap.status !== "ready" || snap.groups === null) return undefined;
    const { newGroups } = splitInboxGroups(snap.groups);
    const rows = newGroups.slice(0, TOP_ROWS).map((g) => {
      const row = describeInboxGroup(g);
      return { group: g.group, label: formatInboxMenuRowLabel(row) };
    });
    return { count: snap.count, rows };
  };
  const syncInboxSub = () => {
    const want =
      bridge.state.status === "connected" &&
      bridge.state.principal === "owner" &&
      bridge.state.capabilities.includes(CAP.inbox);
    if (want && !trayInboxUnsub) {
      trayInboxUnsub = hub.subscribe({ kind: "inbox.list" }, () => notificationsChanged()).unsubscribe;
    } else if (!want && trayInboxUnsub) {
      trayInboxUnsub();
      trayInboxUnsub = null;
    }
  };
  const updateTray = () => {
    const connected = bridge.state.status === "connected";
    const notifications = connected && bridge.state.principal === "owner" ? center.view() : undefined;
    const inbox = inboxTrayView();
    const chatUnread = connected ? hub.getUnreadCount() : 0;
    tray?.update({
      profiles: store.views(),
      activation: activator.state,
      conn: bridge.state,
      cli,
      update: updates.state,
      home: homedir(),
      notifications,
      inbox,
      chatUnread,
      unreadBadge: settings.app.notifications.badge,
    });
  };
  // The Dock's count (macOS; Linux launchers that show one).
  let badged = -1;
  notificationsChanged = () => {
    const v = center.view();
    const inbox = inboxTrayView();
    const chatUnread = bridge.state.status === "connected" ? hub.getUnreadCount() : 0;
    const n = trayUnreadCount({ notifications: v, inbox, chatUnread, unreadBadge: settings.app.notifications.badge });
    if (n !== badged) badged = app.setBadgeCount(n) ? n : badged;
    if (hooks) hooks.badgeCount = n;
    updateTray();
  };
  // Keep Main's chats.summary live even when the window is hidden so tray/Dock unread stays current.
  trayHubUnsub = hub.subscribe({ kind: "chats.summary" }, () => notificationsChanged()).unsubscribe;
  const notify = () => {
    notificationsChanged();
    send(CH.profiles, profilesState(store, activator, settings));
  };
  updates.onChange((s) => {
    send(CH.updates, s);
    updateTray();
    updateAppMenu();
  });
  // The local node below its server's min_node_protocol (426): only a Desktop
  // update brings a newer node.
  const checkSkew = () =>
    void coreOf().then((version) => updates.setNodeSkew(activator.state.phase === "ready" ? nodeSkew(activator.state.node, bridge.state, version) : null));
  activator.onChange(() => {
    widgetWindows?.switchProfile(activator.state.activeId);
    browserViews?.setActiveProfile(activator.state.activeId ?? store.activeId ?? null);
    notify();
    checkSkew();
    updates.serverChanged();
  });
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    if (htmlFrameNonce(details.url)) return cb({}); // its own CSP
    cb({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": [csp(devServer)] } });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => {
    // The microphone, for voice input; nothing else (no camera).
    const media = details as { mediaTypes?: string[] };
    const ok = _wc === win?.webContents && permission === "media" && isAppUrl(details.requestingUrl, appRef) && !(media.mediaTypes ?? []).includes("video");
    if (!ok || process.platform !== "darwin") return cb(ok);
    // macOS asks once (NSMicrophoneUsageDescription); a refusal there
    // would otherwise record silence.
    void systemPreferences.askForMediaAccess("microphone").then(cb, () => cb(false));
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
  // The empty page a stored HTML page is written into (@axe-os/ui HtmlFrame),
  // with its own CSP in place of the renderer's: only the frame's scripts run,
  // in an opaque origin.
  protocol.handle(HTML_FRAME_SCHEME, (req) => {
    const nonce = htmlFrameNonce(req.url);
    if (!nonce) return new Response("Not Found", { status: 404 });
    return new Response(frameShell(nonce), {
      headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": `${frameCsp(nonce)}; sandbox allow-scripts` },
    });
  });
  const installer = new CliInstaller({
    bundled,
    home: homedir(),
    // The Electron end-to-end check links into a scratch folder instead.
    systemDir: process.env.AXE_DESKTOP_CLI_SYSTEM_DIR || undefined,
    pathDirs: () => loginShellPath(),
    admin: process.platform === "darwin" ? osascriptAdmin : undefined,
    // Axe owns `axe` in the shell: Axe Edge links one only while Axe is not installed.
    owner:
      id.kind === "edge"
        ? () => (process.env.AXE_DESKTOP_STABLE_AXE !== undefined ? process.env.AXE_DESKTOP_STABLE_AXE || null : (stableAxeCandidates(homedir()).find((p) => existsSync(p)) ?? null))
        : undefined,
  });
  // Remote control (`axe rc`): Desktop answers the requests its server
  // relays; the renderer applies them (renderer/rc-ui.ts).
  const rcUi = new RcUiChannel((id, call) => {
    if (!win || win.isDestroyed()) return false;
    send(CH.rcCall, { id, call });
    return true;
  });
  const rcInfo = () => {
    const id = store.activeId;
    return {
      client_id: id ? store.rcClientId(id) : "none",
      name: hostname(),
      profile: id ? store.get(id)?.name : undefined,
      app_version: app.getVersion(),
    };
  };
  const rcHost = new RcHost({
    ui: (call) => rcUi.call(call),
    info: rcInfo,
    policy: {
      get: () => settings.app.rc,
      set: (patch) => {
        const next = settings.set({ rc: patch });
        notify();
        bridge.refreshRcHello();
        return next.rc;
      },
    },
    theme: {
      get: () => settings.app.theme,
      set: (theme) => {
        settings.set({ theme });
        syncNativeTheme();
        notify();
      },
    },
    ...(dockIcon && {
      appIcon: {
        get: () => settings.app.appIcon,
        set: (appIcon) => {
          settings.set({ appIcon });
          dockIcon.sync();
          notify();
        },
      },
    }),
    notifications: {
      get: () => settings.app.notifications,
      set: (patch) => {
        settings.set({ notifications: patch });
        notify();
      },
    },
    window: windowControl(() => win, (w) => screen.getDisplayMatching(w.getBounds()).workArea),
    activeProfile: () => (store.activeId ? (store.get(store.activeId)?.name ?? null) : null),
    screenshot: (args) =>
      captureScopedScreenshot(args, {
        measure: async (target, waitReady, timeoutMs) => {
          const r = await rcUi.call({ op: "screenshot_measure", target, waitReady, timeoutMs });
          if (!r) return { ok: false, error: { status: 409, code: "rc_unavailable", message: "Axe Desktop has no window open" } };
          if (!r.ok) return r;
          return { ok: true, value: r.value as MeasuredScreenshotTarget };
        },
        captureMain: async (rect) => {
          if (!win || win.isDestroyed()) return null;
          return win.webContents.capturePage(rect);
        },
        getChildViews: () => [...(browserViews?.getVisibleViews() ?? []), ...(widgetViews?.getVisibleViews() ?? []), ...(cardsView?.capture() ?? [])],
        uploadBlob: (f) => bridge.uploadBlob(f),
      }),
    onDriveChange: (view) => send(CH.rcDrive, view),
    onLease: (lease) => telemetry.lease(lease),
    claim: (rid, answer) => bridge.claimRc(rid, answer),
    onTakeOverChat: (bot) => {
      void (async () => {
        const paired = await bridge.pairChat(bot);
        if (!paired.ok) return;
        await bridge.sendMessage({
          chatId: paired.value.id,
          text: `Took over the window from ${bot}`,
          attachments: [],
          idempotencyKey: `rc-takeover-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        });
      })();
    },
  });
  onWindowMoved = () => rcHost.onSettingsChanged();
  bridge.setRc({
    hello: () => ({ ...rcInfo(), rc: RC_LEVEL, features: RC_FEATURES, enabled: rcHost.enabled }),
    handle: (req) => rcHost.handle(req),
    cancel: (rid) => rcHost.cancelRequest(rid),
    runEnded: (run) => rcHost.onRunEnded(run),
    watch: (req, emit) => rcHost.watch(req, emit),
    unwatch: (sid) => rcHost.unwatch(sid),
    reset: () => rcHost.onDisconnect(),
  });
  // Parakeet's helper ships beside the app's axe.
  parakeet = new Parakeet({ bin: join(dirname(axe ?? ""), "axe-parakeet") });
  localStt = new LocalStt({
    axe,
    setting: () => settings.app.sttModel,
    changed: () => send(CH.localStt, null),
    // Core ML prepares the model on its first load: not during a dictation.
    installed: (id, dir) => id === PARAKEET && parakeet?.warm(dir),
    removing: (id) => id === PARAKEET && parakeet?.stop(),
  });
  browserViews = new BrowserViewManager({
    getActiveProfileId: () => activator.state.activeId ?? store.activeId ?? null,
    getServerUrl: () => bridge.serverUrl,
    requestTunnelAuthHandoff: (tunnelId, next) => bridge.requestTunnelAuthHandoff(tunnelId, next),
    requestControlPlaneSession: () => bridge.createBrowserSession(),
    revokeControlPlaneSession: (cookieHeader, serverUrl) => bridge.endBrowserSession(cookieHeader, serverUrl),
    emit: (event) => send(CH.browserEvent, event),
    onFound: (found) => send(CH.foundInView, found),
    openExternal: async (url) => {
      const no = externalRefusal(url, bridge.serverUrl);
      if (no) return { ok: false, status: 403, error: no };
      await shell.openExternal(url);
      return { ok: true, value: null };
    },
    copy: (t) => clipboard.writeText(t),
    originals,
    fetch: (partition, url, init) => session.fromPartition(partition).fetch(url, init),
    onCloseActivePane: (paneId) => dispatchCloseActivePane("child-view", paneId),
    onNewTab: () => dispatchNewTab("child-view"),
    onChatShortcut: (command) => dispatchChatShortcut(command, "child-view"),
    onSelectTab: (tab) => dispatchSelectTab(tab, "child-view"),
    onAppKey: dispatchAppKey,
    focusHost: () => {
      telemetry.shortcut("focus_address", "browser");
      focusMainIfActive();
    },
    onFocusedViewDestroyed: focusMainIfActive,
    preloadPath: join(import.meta.dirname, "../preload/browser-pane.cjs"),
  });
  registerPaneSeal(ipcMain, { isPane: (sender) => browserViews.isPaneContents(sender), getServerUrl: () => bridge.serverUrl });
  const viewDeps: Pick<WidgetViewManagerDeps, "hub" | "fetchDoc" | "fetchBlobBytes" | "preloadPath"> = {
    hub,
    fetchDoc: async (path, version) => {
      const r = await bridge.getDoc(path, version);
      return r.ok ? { ok: true, value: { content: r.value.content ?? "" } } : r;
    },
    fetchBlobBytes: async (sha256) => {
      try {
        const res = await bridge.blob(sha256);
        if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
        const buf = new Uint8Array(await res.arrayBuffer());
        return { ok: true, value: buf };
      } catch {
        return { ok: false, status: 0, error: "failed to fetch widget bundle blob" };
      }
    },
    preloadPath: join(import.meta.dirname, "../preload/widget-sandbox.cjs"),
  };
  widgetWindows = new WidgetWindows({
    userData, app: appRef, hub: hubBridge, views: viewDeps,
    profile: () => bridge.state.status === "unauthorized" ? null : activator.state.activeId,
    showMain: showWindow, shellKey,
    dispatch: (profile, paneId, request) => send(CH.widgetRequest, { profile, paneId, request }),
  });
  widgetViews = new WidgetViewManager({
    ...viewDeps,
    emit: (event) => send(CH.widgetEvent, event),
    onFound: (found) => send(CH.foundInView, found),
    onCloseActivePane: (paneId) => dispatchCloseActivePane("child-view", paneId),
    onNewTab: () => dispatchNewTab("child-view"),
    onChatShortcut: (command) => dispatchChatShortcut(command, "child-view"),
    onSelectTab: (tab) => dispatchSelectTab(tab, "child-view"),
    onAppKey: dispatchAppKey,
    onFocusedViewDestroyed: focusMainIfActive,
  });
  if (hooks) {
    hooks.browserViews = browserViews;
    hooks.widgetViews = widgetViews;
  }
  const manager = new TerminalManager((source, owner, size, on) => {
    if (source.source === "local") return axe ? localTransport(axe, size, on) : failedTransport(on);
    // Only a node this profile's server lists, and never this computer through the server and back.
    const node = hub.getNodes().find((n) => n.name === source.nodeId);
    if (!node) return failedTransport(on, "Axe does not see that node on its server now.");
    if (node.here) return failedTransport(on, "That node is this computer. Choose Local.");
    return nodeTransport(() => bridge.dialShell({ node: source.nodeId, ...size, owner }), owner, on);
  });
  terminals = manager;
  registerTerminalIpc(ipcMain, {
    app: appRef,
    manager,
    mainSender: () => win?.webContents.id,
    profile: () => activator.state.activeId,
    widgetWindow: (sender) => widgetWindows.entries.get(sender),
  });
  const firstRun = new FirstRun({ store, activator, uiStates, notify });
  registerIpc(ipcMain, {
    mainSender: () => win?.webContents.id,
    widgetWindows,
    bridge,
    windowState: () => windowChrome?.getState() ?? computeWindowState(process.platform, false),
    syncState: () => hub.getSyncState(),
    networkChanged: () => hub.networkChanged(),
    retry: () => hub.retry(),
    hub: hubBridge,
    browserViews,
    widgetViews,
    terminals: manager,
    cardsView: { place: (frame, bounds) => cardsView?.place(frame, bounds) },
    focusHost: focusMainIfActive,
    rc: {
      reply: (id, r) => rcUi.reply(id, r),
      state: (p) => rcHost.notify(p),
      drive: () => rcHost.driveView(),
      respondConsent: (id, dec) => rcHost.respondConsent(id, dec),
      takeOver: () => rcHost.takeOver(),
      tour: (bot) => rcHost.setTour(bot),
      resume: () => rcHost.resumeDriver(),
      undo: (cid) => rcHost.undo(cid),
      humanInput: () => rcHost.noteHumanInput(),
      answer: (id, answer) => rcHost.answerQuestion(id, answer),
      answerTyping: (id) => rcHost.questionTyping(id),
    },
    drafts,
    workspaces,
    uiStates,
    layouts,
    copy: (t) => clipboard.writeText(t),
    menu: chooser(popup),
    originals,
    clicks: pageClicks,
    fetchShown: (url) => session.defaultSession.fetch(url, { credentials: "omit" }),
    cli: { installer, profilesRoot: join(userData, "profiles"), copy: (t) => clipboard.writeText(t) },
    updates,
    transcriber: new Transcriber({ axe, parakeet, dir: (id) => localStt!.dir(id), say: (t) => send(CH.liveText, t) }),
    localStt,
    profiles: {
      store,
      activator,
      firstRun,
      pickFolder: async () => {
        const opts = { properties: ["openDirectory" as const, "createDirectory" as const], buttonLabel: "Choose" };
        const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
        return r.canceled ? null : (r.filePaths[0] ?? null);
      },
      settings,
      settingsChanged: () => {
        syncNativeTheme();
        dockIcon?.sync();
        rcHost.onPolicyChanged();
        rcHost.onSettingsChanged();
        bridge.refreshRcHello();
      },
      probe: (cfg) => probeServer(cfg, fetcher, undefined, appGate),
      detectLocal: (listen) => healthy(fetcher, `http://${listen}`),
      reveal: (dir) => shell.showItemInFolder(dir),
      notify,
      enroller,
      pairing: { get: () => pairing, clear: () => (pairing = null) },
      redeemPairing: (server, code) => redeemPairing(server, code, `${id.name} (${hostname()})`, fetcher),
    },
    app: appRef,
    openExternal: (url) => shell.openExternal(url),
    notify: {
      setViewing: (ids) => {
        viewing = ids;
        hub.setViewing(ids);
      },
      takeOpenTarget: (profileId, connected) => openTargets.take(profileId, connected),
      offer: () =>
        notificationOffer({
          state: () => bridge.state,
          dismissed: () => settings.app.notifications.offerDismissed,
          started: async () => {
            const tasks = await bridge.request<unknown>("GET", "/api/tasks?limit=1");
            if (tasks.ok && Array.isArray(tasks.value) && tasks.value.length > 0) return true;
            const chats = await bridge.listChats();
            if (!chats.ok) return false;
            const me = bridge.state.principal;
            for (const c of chats.value.filter((x) => x.last_message !== null && x.members.some((m) => m.principal === me)).slice(0, 5)) {
              const m = await bridge.listMessages(c.id, { limit: 50 });
              if (!m.ok) continue;
              const asked = m.value.findIndex((x) => x.sender === me);
              if (asked >= 0 && m.value.slice(asked).some((x) => x.sender.startsWith("bot:"))) return true;
            }
            return false;
          },
          listSubscriptions: () => bridge.listSubscriptions(),
          setSubscription: (b) => bridge.setSubscription(b),
        }),
      openSettings: async () => {
        if (process.platform !== "darwin") return { ok: false, status: 404, error: "Notification settings open on macOS only" };
        await shell.openExternal("x-apple.systempreferences:com.apple.preference.notifications");
        return { ok: true, value: null };
      },
      enable: async () => {
        const r = await enableDefaults({ setSubscription: (b) => bridge.setSubscription(b) });
        if (!r.ok) return r;
        settings.set({ notifications: { offerDismissed: true } });
        notify();
        // One benign banner: macOS asks to allow notifications on the first.
        if (Notification.isSupported())
          new Notification({ title: "Notifications are on", body: "Escalations, bot replies and failures arrive here.", silent: true }).show();
        return r;
      },
    },
    telemetry,
    privacy: telemetry.privacy,
    trace,
  });
  let servedBy = "";
  bridge.onState((s) => {
    // What its admin allows, on every new connection.
    const now = s.status === "connected" ? `${currentProfileId()} ${s.host}` : "";
    if (now && now !== servedBy) void telemetry.privacy.connected();
    servedBy = now;
    const pid = currentProfileId();
    if (pid && s.serverVersion && ranges.record(pid, s.host, s.desktopCompat ?? null)) updates.serverChanged();
    if (s.status === "unauthorized") widgetWindows?.switchProfile(null);
    send(CH.state, s);
    syncInboxSub();
    notificationsChanged();
    checkSkew();
  });
  bridge.onEvent((e) => {
    send(CH.event, e);
    center.onEvent(e);
  });

  // The menu bar item (macOS; AXE_DESKTOP_TRAY=1 elsewhere).
  if (process.platform === "darwin" || process.env.AXE_DESKTOP_TRAY === "1") {
    const logsOf = (part: "server" | "node") => {
      const p = store.activeId ? store.get(store.activeId) : undefined;
      const dir = part === "server" ? (p?.server.mode === "local" ? p.server.dir : undefined) : p?.node.dir;
      if (!dir) return;
      const file = join(dir, "log", `${part}.log`);
      void shell.openPath(existsSync(file) ? file : join(dir, "log"));
    };
    tray = new AppTray({
      open: showWindow,
      openPortal: () => {
        if (bridge.serverUrl) void shell.openExternal(`${bridge.serverUrl}/`);
      },
      switchTo: (id) => void activator.switchTo(id),
      restart: () => void activator.reload(),
      stop: () => void activator.stopDaemons(),
      logs: logsOf,
      checkUpdates: checkUpdatesFromMenu,
      downloadUpdate: () => void updates.download().catch(() => {}),
      retryUpdate: () => void updates.check(),
      installUpdate: () => {
        try {
          updates.install();
        } catch {
          // Nothing ready: the menu offers it only when it is.
        }
      },
      openNotification: (id) => center.open(id),
      openInbox: () => openTargets.open({ kind: "inbox" }),
      openInboxGroup: (group) => {
        const snap = hub.snapshot({ kind: "inbox.list" });
        const found = snap.groups?.find((g) => g.group === group);
        if (!found) {
          openTargets.open({ kind: "inbox" });
          return;
        }
        const row = describeInboxGroup(found);
        if (row.isUnread && row.latestEventId > 0) {
          void hub.action({ type: "readInbox", group: row.group, upto: row.latestEventId });
        }
        const target = row.openTarget;
        if (target.kind === "chat") {
          openTargets.open({ kind: "chat", chatId: target.chatId, threadId: null });
        } else if (target.kind === "thread") {
          openTargets.open({ kind: "chat", chatId: target.parentChatId ?? target.chatId, threadId: target.parentChatId ? target.chatId : null });
        } else if (target.kind === "ref") {
          openTargets.open({ kind: "ref", ref: target.ref });
        } else if (target.notices[0]) {
          openTargets.open({ kind: "notice", notice: target.notices[0] });
        } else {
          openTargets.open({ kind: "inbox" });
        }
      },
      mute: (how) => {
        settings.set({ notifications: { mutedUntil: how === "off" ? null : muteUntil(how, Date.now()) } });
        notify();
      },
      quit: () => app.quit(),
      quitAndStop: () =>
        void activator.quitAndStop().then((done) => {
          if (done) app.quit();
        }),
    });
    if (hooks) hooks.tray = tray;
    const readCli = () =>
      void installer
        .inspect()
        .then((s) => {
          cli = s;
          updateTray();
        })
        .catch(() => {});
    readCli();
    setInterval(readCli, 5 * 60_000).unref();
    updateTray();
  }
  // How the daemons stand (a crash, the node's runs, a pending core
  // restart after an upgrade), for the menu bar and Settings.
  setInterval(() => void activator.refresh(), 5000).unref();

  createWindow();
  if (store.activeId) void activator.switchTo(store.activeId).then(() => activator.refresh());
  // Nothing saved: this Mac starts while the window opens. A pairing link
  // that opened the app names another server: nothing starts here.
  else if (!pairing) firstRun.start();
  // On launch, then every 6 hours.
  updates.start();
  app.on("activate", showWindow);
});

app.on("before-quit", () => {
  quitting = true;
  widgetWindows?.switchProfile(null);
  terminals?.closeAll();
  // A download in progress stops cleanly (no partial files).
  localStt?.stop();
  parakeet?.stop();
  drafts?.flush();
  workspaces?.flush();
  uiStates?.flush();
  layouts?.flush();
  browserViews?.destroyAll();
  widgetViews?.destroyAll();
  trayHubUnsub?.();
  trayHubUnsub = null;
  trayInboxUnsub?.();
  trayInboxUnsub = null;
  hubBridge?.dispose();
  hub?.dispose();
  // The active profile's daemons keep running (§3.5).
  if (activator) activator.quit();
  else bridge.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
