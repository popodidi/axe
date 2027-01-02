/**
 * Every IPC handler, registered on one `ipcMain`: the sender frame must be
 * the app's renderer and every payload passes its validator
 * (`shared/ipc.ts`) before the bridge, the draft store or the shell sees it.
 * A refused call answers `{ok: false, status: 400|403}`; nothing throws
 * across the boundary.
 */
import { validateInstall } from "../shared/cli";
import { CH, InvalidPayload, validate, type ItemAction, type LinkMenuPick, type MenuLink, type OpenTarget, type Result, type WindowState } from "../shared/ipc";
import { validateProfile, type PairingRequest, type ProbeResult, type ProfilesState } from "../shared/profiles";
import { draftKey, isTouchScopeAuthorized, parseRef, portalPath, storeManifestDocPath } from "@axe-os/client-core";
import { CliError, type CliInstaller } from "./cli/cli-installer";
import { PairingError } from "./client/pairing";
import { logPlace } from "./daemon-log";
import { shellEnv } from "./cli/shell-env";
import type { BridgeConfig, ClientBridge } from "./client/client-bridge";
import type { DraftStore } from "./drafts";
import type { ProfileStateStore } from "./profile-state-store";
import type { BrowserViewManager } from "./browser-views";
import type { WidgetWindows } from "./widget-windows";
import { actionEntries, hasPortalPage, linkItems, mediaLink, type ChooseMenu, type PageClicks, type PageMedia } from "./context-menu";
import type { Original, Originals } from "./originals";
import { allowsWidgetIpc } from "./widget-window-state";
import type { WindowWidget, WidgetRequest } from "../shared/widget-window";
import type { WidgetViewManager } from "./widget-views";
import { TERMINAL_WIDGET } from "../shared/terminal";
import type { TerminalManager } from "./terminal/terminal-manager";
import type { CardsView } from "./cards-view";
import type { HubIpcBridge, WebContentsLike } from "./hub/hub-ipc-bridge";
import type { ProfileActivator } from "./profile/profile-activator";
import { ProfileStoreError, serverUrlOf, type Profile, type ProfileStore } from "./profile/profile-store";
import { FirstRun } from "./profile/first-run";
import { KeyStoreUnavailable } from "./profile/secrets";
import { externalRefusal, validSender } from "./security";
import type { AppSettingsStore } from "./settings";
import type { Telemetry } from "./telemetry";
import type { Privacy } from "./telemetry/privacy";
import { registerPrivacy } from "./telemetry/privacy-ipc";
import { UpdateError, type UpdateService } from "./updater/update-service";
import type { LocalStt, Transcriber } from "./voice/transcriber";
import { EMPTY_RC_DRIVE, type RcAnswer, type RcConsentDecision, type RcDriveView, type RcUiReply } from "../shared/rc";

type Frame = { url: string; parent?: unknown } | null | undefined;
export type InvokeEvent = { senderFrame: Frame; sender?: WebContentsLike };
type IpcMainLike = {
  handle(channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => unknown): void;
  on(channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => void): void;
};

export type ProfileDeps = {
  store: ProfileStore;
  activator: ProfileActivator;
  /** The first run and every new profile; absent: one over the store and activator. */
  firstRun?: FirstRun;
  /** The system's folder picker; absent: `pickFolder` answers 404. */
  pickFolder?: () => Promise<string | null>;
  /** App-level settings (`settings.json`). */
  settings: AppSettingsStore;
  /** After Settings changed the app settings (the update channel follows). */
  settingsChanged?: () => void;
  probe: (cfg: BridgeConfig) => Promise<ProbeResult>;
  detectLocal: (listen: string) => Promise<boolean>;
  reveal: (dir: string) => void;
  /** Pushes the profiles state to the renderer after a change. */
  notify: () => void;
  /** Node enrollment: a pairing link's join code for a new profile, and
   * removing an enrolled node on its server. */
  enroller?: { offerCode(id: string, code: string): void; remove(p: Profile): Promise<void>; forget(p: Profile): void };
  /** The `axe-desktop://connect` link waiting for the user's answer. */
  pairing?: { get(): PairingRequest | null; clear(): void };
  /** Trades a link's pairing code for an API key on its server
   * (`client/pairing.ts`); throws a `PairingError`. */
  redeemPairing?: (serverUrl: string, code: string) => Promise<string>;
};

export type CliDeps = {
  installer: CliInstaller;
  /** Where profile directories live (`<root>/<id>/…`), for the shell env's token file. */
  profilesRoot: string;
  /** The system clipboard. */
  copy: (text: string) => void;
};

export type IpcDeps = {
  mainSender?: () => number | undefined;
  widgetWindows?: WidgetWindows;
  bridge: ClientBridge;
  /** Current native window chrome/fullscreen state; absent defaults to windowed without inset. */
  windowState?: () => WindowState;
  syncState?: () => import("../shared/ipc").SyncState;
  networkChanged?: () => void;
  retry?: () => void;
  /** Main-hosted data hub IPC bridge; absent: hub calls answer 404. */
  hub?: HubIpcBridge;
  drafts: DraftStore;
  /** Per-profile canvas workspace persistence; absent: returns null. */
  workspaces?: ProfileStateStore;
  /** Per-profile companion/view state (`src/renderer/ui-state.ts`); absent: returns null. */
  uiStates?: ProfileStateStore;
  layouts?: ProfileStateStore;
  /** Main-managed isolated WebContentsView manager for `axe.browser` panes. */
  browserViews?: BrowserViewManager;
  /** Main-managed isolated WebContentsView manager for Tier-2 generated widgets. */
  widgetViews?: WidgetViewManager;
  /** The shells of the Terminal panes (their calls: `terminal/terminal-ipc.ts`). */
  terminals?: Pick<TerminalManager, "reconcile">;
  /** The native view of the cards at the top of the window. */
  cardsView?: Pick<CardsView, "place">;
  profiles: ProfileDeps;
  /** The `axe` command in PATH; absent: the CLI calls answer 404. */
  cli?: CliDeps;
  /** Desktop's own updates; absent: the update calls answer 404. */
  updates?: UpdateService;
  /** Voice input's speech-to-text; absent: `transcribe` answers 404. */
  transcriber?: Transcriber;
  /** This Mac's speech models; absent: the local model calls answer 404. */
  localStt?: LocalStt;
  app: { rendererFile: string; devServer?: string };
  openExternal: (url: string) => Promise<void>;
  /** The system clipboard (Electron's `clipboard.writeText`); absent: `copyText` answers 404. */
  copy?: (text: string) => void;
  /** Shows a system menu; the id of what was picked. Absent: `linkMenu` answers 404. */
  menu?: ChooseMenu;
  /** Copy image and Save as (`originals.ts`), and what was clicked in stored HTML pages. */
  originals?: Pick<Originals, "copyImage" | "save">;
  clicks?: PageClicks;
  /** How a stored HTML page asks for its pictures. */
  fetchShown?: (url: string) => Promise<Response>;
  /** Moves native keyboard focus back to the host window (e.g. opening chat from a child WebContentsView). */
  focusHost?: () => void;
  /** The owner's notifications on this Mac; absent: the calls answer 404. */
  notify?: NotifyIpc;
  /** The local activity log (`telemetry/`). */
  telemetry?: Pick<Telemetry, "ipc" | "layout" | "note">;
  /** What is sent, and problem reports (`telemetry/privacy.ts`). */
  privacy?: Privacy;
  /** Every reply as it leaves Main (the IPC trace, `AXE_DESKTOP_IPC_TRACE`). */
  trace?: (channel: string, reply: unknown) => void;
  /** Remote control's window side: the renderer's answers, state changes,
   * drive state, consent responses, takeover, resume, undo and human input. */
  rc?: {
    reply(id: number, reply: RcUiReply): void;
    state?(patch: Record<string, unknown>): void;
    drive?(): RcDriveView;
    respondConsent?(id: string, decision: RcConsentDecision): boolean;
    takeOver?(): boolean;
    tour?(bot: string | null): void;
    resume?(): boolean;
    undo?(changeId?: number): Promise<{ ok: boolean; reverted: number }>;
    humanInput?(): void;
    answer?(id: string, answer: RcAnswer): boolean;
    answerTyping?(id: string): void;
  };
};

export type NotifyIpc = {
  setViewing(chatIds: number[]): void;
  /** The clicked notification's target for the window showing this profile, once (open-target.ts). */
  takeOpenTarget(profileId: string, connected: boolean): OpenTarget | null;
  offer(): Promise<Result<{ offer: boolean }>>;
  enable(): Promise<Result<null>>;
  /** Opens the system's notification settings (macOS only). */
  openSettings(): Promise<Result<null>>;
};

/** What the renderer knows about profiles: redacted views only. */
export function profilesState(store: ProfileStore, activator: ProfileActivator, settings: AppSettingsStore): ProfilesState {
  return { profiles: store.views(), activation: activator.state, app: settings.app, edge: settings.edge, keyStore: store.keyStore() };
}

const SHA256 = /^[0-9a-f]{64}$/;

const refused = (status: number, error: string): Result<never> => ({ ok: false, status, error });

const sameOrigin = (a: string, b: string) => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
};

export function registerIpc(ipc: IpcMainLike, d: IpcDeps) {
  const guard =
    <A extends unknown[]>(fn: (...args: A) => unknown) =>
    async (e: InvokeEvent, ...args: unknown[]) => {
      if (!validSender(e.senderFrame, d.app)) return refused(403, "not the app's renderer");
      try {
        return await fn(...(args as A));
      } catch (err) {
        if (err instanceof InvalidPayload || err instanceof ProfileStoreError) return refused(400, err.message);
        if (err instanceof KeyStoreUnavailable) return refused(503, err.message);
        if (err instanceof CliError || err instanceof UpdateError || err instanceof PairingError) return refused(err.status, err.message);
        return refused(500, err instanceof Error ? err.message : "failed");
      }
    };
  const owner = (e: InvokeEvent) => e.sender && d.widgetWindows?.entries.get(e.sender.id);
  const allowed = (e: InvokeEvent, channel: string, args: unknown[]) =>
    !d.mainSender || (!!e.sender && (e.sender.id === d.mainSender() || allowsWidgetIpc(owner(e), channel, args)));
  const traced = d.trace;
  // Every channel goes through one of these two, so the activity log has all of them.
  const handle = (channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => Promise<unknown>) =>
    ipc.handle(channel, async (e, ...args) => {
      if (!allowed(e, channel, args)) return refused(403, "unexpected window");
      const startedAt = performance.now();
      const reply = await fn(e, ...args);
      const failed = reply as { ok?: unknown; error?: unknown } | null | undefined;
      if (failed && typeof failed === "object" && failed.ok === false) d.privacy?.errors.add(`${channel.replace(/^axe:/, "")}: ${String(failed.error)}`);
      d.telemetry?.ipc(channel, startedAt, reply, channel === CH.hubAction ? args[0] : undefined);
      traced?.(channel, reply);
      return reply;
    });
  const on = (channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => void) =>
    ipc.on(channel, (e, ...args) => {
      if (!allowed(e, channel, args)) return;
      const startedAt = performance.now();
      fn(e, ...args);
      d.telemetry?.ipc(channel, startedAt, undefined);
    });
  ipc.on(CH.telemetry, (e, note) => {
    if (allowed(e, CH.telemetry, []) && validSender(e.senderFrame, d.app)) d.telemetry?.note(note);
  });
  if (d.privacy) registerPrivacy({ handle, on, guard, valid: (e) => validSender(e.senderFrame, d.app) }, d.privacy);
  const P = d.profiles;
  const key = (chat: number) => draftKey(P.activator.state.activeId ?? "none", d.bridge.state.principal, chat);
  const b = d.bridge;
  handle(CH.getState, guard(() => b.state));
  handle(CH.getSyncState, guard(() => d.syncState?.() ?? { phase: "live", updatedAt: null, waiting: 0, nextTryAt: null }));
  on(CH.networkChanged, (e) => {
    if (allowed(e, CH.networkChanged, []) && validSender(e.senderFrame, d.app)) d.networkChanged?.();
  });
  handle(CH.getWindowState, guard(() => d.windowState?.() ?? { fullscreen: false, trafficLightsInset: false }));
  handle(CH.retry, guard(async () => (d.retry ? d.retry() : await b.retry(), { ok: true, value: null })));
  const noHub = () => refused(404, "Data hub is not available in this build");
  handle(CH.hubSubscribe, async (e, view) => {
    if (!validSender(e.senderFrame, d.app)) return refused(403, "not the app's renderer");
    if (!d.hub) return noHub();
    if (!e.sender) return refused(400, "missing sender");
    try {
      const [spec] = validate.hubSubscribe(view);
      const entry = owner(e);
      if (entry) {
        const { manifest, pane } = entry.widget;
        const path = storeManifestDocPath(pane.manifestRef);
        // The store host watches its own manifest. The sandbox itself still
        // subscribes exclusively through WidgetViewManager's capability gate.
        const authorized = entry.store
          ? path && ((spec.kind === "doc.detail" && spec.path === path) || (spec.kind === "docs.list" && spec.prefix === path))
          : manifest.requestedCapabilities.some((c) => c.view === spec.kind);
        if (!authorized) return refused(403, "view unavailable to this widget");
      }
      return d.hub.subscribe(e.sender, spec);
    } catch (err) {
      if (err instanceof InvalidPayload) return refused(400, err.message);
      return refused(500, err instanceof Error ? err.message : "failed");
    }
  });
  on(CH.hubUnsubscribe, (e, subId) => {
    if (!validSender(e.senderFrame, d.app) || !d.hub || !e.sender) return;
    try {
      const [id] = validate.hubSubId(subId);
      d.hub.unsubscribe(e.sender.id, id);
    } catch {
      // Invalid: dropped.
    }
  });
  on(CH.hubSetPaused, (e, subId, paused) => {
    if (!validSender(e.senderFrame, d.app) || !d.hub || !e.sender) return;
    try {
      const [id, p] = validate.hubSetPaused(subId, paused);
      d.hub.setPaused(e.sender.id, id, p);
    } catch {
      // Invalid: dropped.
    }
  });
  handle(CH.getUiState, guard(() => d.uiStates?.get(P.activator.state.activeId ?? "none") ?? null));
  on(CH.setUiState, (e, state) => {
    if (!validSender(e.senderFrame, d.app) || !d.uiStates) return;
    try {
      const [clean] = validate.uiState(state);
      d.uiStates.set(P.activator.state.activeId ?? "none", clean);
    } catch {
      // Invalid: dropped.
    }
  });
  handle(CH.getLayouts, guard(() => d.layouts?.get(P.activator.state.activeId ?? "none") ?? null));
  handle(
    CH.setLayouts,
    guard((state: unknown) => {
      const [clean] = validate.layouts(state);
      if (!d.layouts) return refused(404, "Layouts are not kept in this build");
      d.layouts.set(P.activator.state.activeId ?? "none", clean);
      return ok(null);
    }),
  );
  handle(
    CH.getWorkspace,
    guard(() => {
      const saved = d.workspaces?.get(P.activator.state.activeId ?? "none") ?? null;
      d.telemetry?.layout(saved, true);
      return saved;
    }),
  );
  on(CH.setWorkspace, (e, state) => {
    if (!validSender(e.senderFrame, d.app) || !d.workspaces) return;
    try {
      const [clean] = validate.workspaceState(state);
      d.workspaces.set(P.activator.state.activeId ?? "none", clean);
      d.telemetry?.layout(clean, false);
      if (d.browserViews || d.widgetViews || d.terminals) {
        const active = new Set<string>();
        const terminals = new Set<string>();
        let activeTabPanes: Set<string> | null = null;
        if (clean && typeof clean === "object" && !Array.isArray(clean)) {
          const obj = clean as { panes?: unknown; tabs?: unknown; activeTabId?: unknown };
          if (Array.isArray(obj.tabs)) {
            activeTabPanes = new Set<string>();
            for (const tab of obj.tabs) {
              if (tab && typeof tab === "object" && !Array.isArray(tab)) {
                const tabObj = tab as { id?: unknown; panes?: unknown };
                const tp = tabObj.panes;
                if (tp && typeof tp === "object" && !Array.isArray(tp)) {
                  const isActiveTab = typeof obj.activeTabId === "string" && tabObj.id === obj.activeTabId;
                  for (const [id, pane] of Object.entries(tp as Record<string, { widgetId?: unknown } | null>)) {
                    active.add(id);
                    if (pane?.widgetId === TERMINAL_WIDGET) terminals.add(id);
                    if (isActiveTab) activeTabPanes.add(id);
                  }
                }
              }
            }
          } else if (obj.panes && typeof obj.panes === "object" && !Array.isArray(obj.panes)) {
            for (const id of Object.keys(obj.panes as Record<string, unknown>)) active.add(id);
          }
        }
        d.browserViews?.reconcilePanes(active);
        d.widgetViews?.reconcilePanes(active);
        d.terminals?.reconcile(P.activator.state.activeId ?? "none", terminals);
        if (activeTabPanes) {
          d.browserViews?.hideInactivePanes(activeTabPanes);
          d.widgetViews?.hideInactivePanes(activeTabPanes);
        }
      }
    } catch {
      // Invalid workspace state is dropped.
    }
  });
  const noBrowser = () => refused(404, "Browser panes are not available in this build");
  handle(
    CH.browserMount,
    guard((paneId: unknown, opts: unknown) => (d.browserViews ? d.browserViews.mount(...validate.browserMount(paneId, opts)) : noBrowser())),
  );
  handle(
    CH.browserNavigate,
    guard((paneId: unknown, target: unknown) => (d.browserViews ? d.browserViews.navigate(...validate.browserNavigate(paneId, target)) : noBrowser())),
  );
  handle(
    CH.browserAction,
    guard((paneId: unknown, action: unknown) => (d.browserViews ? d.browserViews.action(...validate.browserAction(paneId, action)) : noBrowser())),
  );
  handle(
    CH.findInView,
    guard(async (paneId: unknown, req: unknown, focus: unknown) => {
      const [pid, words, back] = validate.findInView(paneId, req, focus);
      const find = d.browserViews?.find(pid) ?? d.widgetViews?.find(pid);
      if (!find) return refused(404, `no view for ${pid}`);
      if (words) find.search(words);
      else find.close(back);
      return { ok: true, value: null };
    }),
  );
  on(CH.browserSetBounds, (e, paneId, bounds, visible) => {
    if (!validSender(e.senderFrame, d.app) || !d.browserViews) return;
    try {
      d.browserViews.setBounds(...validate.browserSetBounds(paneId, bounds, visible));
    } catch {
      // Invalid bounds dropped.
    }
  });
  handle(
    CH.browserSetZoom,
    guard((paneId: unknown, zoomFactor: unknown) => (d.browserViews ? d.browserViews.setZoom(...validate.browserSetZoom(paneId, zoomFactor)) : noBrowser())),
  );
  on(CH.browserDestroy, (e, paneId) => {
    if (!validSender(e.senderFrame, d.app) || !d.browserViews) return;
    try {
      const [pid] = validate.browserPaneId(paneId);
      d.browserViews.destroy(pid);
    } catch {
      // Invalid paneId dropped.
    }
  });
  on(CH.browserSetOccluded, (e, occluded) => {
    if (!validSender(e.senderFrame, d.app) || !d.browserViews) return;
    try {
      const [occ] = validate.browserOccluded(occluded);
      d.browserViews.setOccluded(occ);
    } catch {
      // Invalid occlusion flag dropped.
    }
  });
  handle(CH.widgetWindows, guard((profile: string) => d.widgetWindows?.ids(profile) ?? []));
  on(CH.syncWidgetWindow, (e, profile, paneId, widget, open) => {
    if (!validSender(e.senderFrame, d.app) || typeof profile !== "string" || typeof paneId !== "string" || typeof open !== "boolean") return;
    d.widgetWindows?.sync(profile, paneId, widget as WindowWidget | null, open);
  });
  on(CH.widgetRequest, (e, request) => {
    if (validSender(e.senderFrame, d.app) && e.sender) d.widgetWindows?.request(e.sender.id, request as WidgetRequest);
  });
  const viewsFor = (e: InvokeEvent) => owner(e)?.views ?? d.widgetViews;
  const noWidget = () => refused(404, "Generated widgets are not available in this build");
  handle(
    CH.widgetLoadManifest,
    guard((manifestRef: unknown) => (d.widgetViews ? d.widgetViews.loadStoreManifest(...validate.widgetLoadManifest(manifestRef)) : noWidget())),
  );
  handle(
    CH.widgetMount,
    (e, ...args) => guard((paneId: unknown, opts: unknown) => {
      const views = viewsFor(e);
      const [id, mount] = validate.widgetMount(paneId, opts);
      const entry = owner(e);
      if (entry) mount.manifest = entry.widget.manifest;
      return views ? views.mount(id, mount) : noWidget();
    })(e, ...args),
  );
  handle(
    CH.widgetInspect,
    guard((paneId: unknown) => {
      if (!d.widgetViews) return noWidget();
      const [pid] = validate.browserPaneId(paneId);
      return { ok: true, value: d.widgetViews.paneDiagnostics(pid) };
    }),
  );
  on(CH.widgetUpdateConfig, (e, paneId, next) => {
    const views = viewsFor(e);
    if (!validSender(e.senderFrame, d.app) || !views) return;
    try {
      views.updateConfig(...validate.widgetUpdateConfig(paneId, next));
    } catch {
      // Invalid config update dropped.
    }
  });
  on(CH.widgetUpdateEnv, (e, paneId, patch) => {
    const views = viewsFor(e);
    if (!validSender(e.senderFrame, d.app) || !views) return;
    try {
      views.updateEnv(...validate.widgetUpdateEnv(paneId, patch));
    } catch {
      // Invalid env patch dropped.
    }
  });
  on(CH.widgetSetBounds, (e, paneId, bounds, visible) => {
    const views = viewsFor(e);
    if (!validSender(e.senderFrame, d.app) || !views) return;
    try {
      views.setBounds(...validate.browserSetBounds(paneId, bounds, visible));
    } catch {
      // Invalid bounds dropped.
    }
  });
  on(CH.widgetDestroy, (e, paneId) => {
    const views = viewsFor(e);
    if (!validSender(e.senderFrame, d.app) || !views) return;
    try {
      const [pid] = validate.browserPaneId(paneId);
      views.destroy(pid);
    } catch {
      // Invalid paneId dropped.
    }
  });
  on(CH.cardsPlace, (e, frame, bounds) => {
    if (!validSender(e.senderFrame, d.app) || !d.cardsView) return;
    try {
      d.cardsView.place(...validate.cardsPlace(frame, bounds));
    } catch {
      // Invalid bounds dropped.
    }
  });
  on(CH.widgetSetOccluded, (e, occluded) => {
    if (!validSender(e.senderFrame, d.app) || !d.widgetViews) return;
    try {
      const [occ] = validate.browserOccluded(occluded);
      d.widgetViews.setOccluded(occ);
    } catch {
      // Invalid occlusion flag dropped.
    }
  });
  on(CH.hubTouch, (e, scope, opts) => {
    if (!validSender(e.senderFrame, d.app) || !d.hub) return;
    try {
      const [s, o] = validate.hubTouch(scope, opts);
      const entry = owner(e);
      if (entry) {
        const views = new Set(entry.widget.manifest.requestedCapabilities.map((cap) => cap.view));
        if (!isTouchScopeAuthorized(s, views) && !(s === "runs" && views.has("runs.list")) && !(s === "asks" && views.has("asks.list"))) return;
      }
      d.hub.touch(s, o);
    } catch {
      // Invalid: dropped.
    }
  });
  handle(
    CH.hubAction,
    guard((action: unknown) => (d.hub ? d.hub.action(...validate.hubAction(action)) : noHub())),
  );
  handle(CH.hubResync, async (e, subId) => {
    if (!validSender(e.senderFrame, d.app)) return refused(403, "not the app's renderer");
    if (!d.hub) return noHub();
    if (!e.sender) return refused(400, "missing sender");
    try {
      const [id] = validate.hubSubId(subId);
      return d.hub.resync(e.sender.id, id);
    } catch (err) {
      if (err instanceof InvalidPayload) return refused(400, err.message);
      return refused(500, err instanceof Error ? err.message : "failed");
    }
  });
  handle(CH.listChats, guard(() => b.listChats()));
  handle(CH.pageChats, guard((q: unknown) => b.pageChats(...validate.pageChats(q))));
  handle(CH.pairChat, guard((bot: unknown) => b.pairChat(...validate.pairChat(bot))));
  handle(CH.docComment, guard(async (value: unknown) => {
    const write = validate.docComment(value);
    const result = await b.docComment(write);
    if (result.ok && "path" in result.value) d.hub?.refreshDocComments(result.value.path);
    return result;
  }));
  handle(CH.listBots, guard(() => b.listBots()));
  handle(CH.createBot, guard((bot: unknown) => b.createBot(...validate.createBot(bot))));
  handle(CH.listNodes, guard(() => b.listNodes()));
  handle(CH.getRuntimes, guard(() => b.getRuntimes()));
  handle(CH.addRuntime, guard((h: unknown) => b.addRuntime(...validate.harness(h))));
  handle(CH.installRuntime, guard((t: unknown) => b.installRuntime(...validate.runtime(t))));
  handle(CH.loginRuntime, guard((n: unknown, how: unknown) => b.loginRuntime(...validate.loginRuntime(n, how))));
  handle(CH.submitForm, guard((f: unknown, sealed: unknown) => b.submitForm(...validate.submitForm(f, sealed))));
  handle(CH.getForm, guard((f: unknown) => b.getForm(...validate.form(f))));
  handle(CH.getPlacement, guard((of: unknown) => b.placement(...validate.placement(of))));
  handle(CH.listMessages, guard((c: unknown, q: unknown) => b.listMessages(...validate.listMessages(c, q))));
  handle(CH.sendMessage, guard((m: unknown) => b.sendMessage(...validate.sendMessage(m))));
  handle(CH.editMessage, guard((c: unknown, m: unknown, body: unknown) => b.editMessage(...validate.editMessage(c, m, body))));
  handle(CH.openThread, guard((c: unknown, m: unknown) => b.openThread(...validate.chatMsg(c, m))));
  handle(CH.pressButton, guard((c: unknown, m: unknown, data: unknown, k: unknown) => b.pressButton(...validate.pressButton(c, m, data, k))));
  handle(CH.markRead, guard((c: unknown, s: unknown) => b.markRead(...validate.markRead(c, s))));
  handle(CH.blobText, guard((sha: unknown) => b.blobText(...validate.sha256(sha))));
  handle(CH.uploadBlob, guard((f: unknown) => b.uploadBlob(...validate.uploadBlob(f, b.state.maxBlobBytes ?? 1 << 30))));
  handle(CH.getDraft, guard((c: unknown) => d.drafts.get(key(...validate.chatId(c)))));
  handle(
    CH.transcribe,
    guard((a: unknown) => (d.transcriber ? d.transcriber.transcribe(...validate.transcribe(a)) : refused(404, "Voice input is not available in this build"))),
  );
  handle(CH.cancelTranscribe, guard(() => (d.transcriber?.cancel(), ok(null))));
  handle(CH.startLive, guard((id: unknown) => (d.transcriber ? d.transcriber.startLive(...validate.liveId(id)) : refused(404, "Voice input is not available in this build"))));
  handle(CH.endLive, guard((id: unknown) => (d.transcriber ? d.transcriber.endLive(...validate.liveId(id)) : refused(404, "Voice input is not available in this build"))));
  on(CH.liveAudio, (e, id, pcm) => {
    if (!validSender(e.senderFrame, d.app)) return;
    try {
      d.transcriber?.liveAudio(...validate.liveAudio(id, pcm));
    } catch {
      // Audio that is none is dropped.
    }
  });
  const noStt = () => refused(404, "Speech models are not available in this build");
  const local = d.localStt;
  handle(CH.getLocalStt, guard(() => (local ? local.view() : noStt())));
  handle(CH.installLocalStt, guard((m: unknown) => (local ? local.install(...validate.sttModel(m)) : noStt())));
  handle(CH.cancelLocalStt, guard((m: unknown) => (local ? local.cancel(...validate.sttModel(m)) : noStt())));
  handle(CH.removeLocalStt, guard((m: unknown) => (local ? local.remove(...validate.sttModel(m)) : noStt())));
  handle(CH.getNodeStt, guard((n: unknown) => b.nodeStt(...validate.nodeStt(n))));
  handle(CH.setNodeStt, guard((n: unknown, m: unknown) => b.setNodeStt(...validate.setNodeStt(n, m))));
  handle(CH.installNodeStt, guard((n: unknown, m: unknown) => {
      const [node, model] = validate.nodeSttModel(n, m);
      return b.nodeSttAction(node, "install", model);
    }));
  handle(CH.cancelNodeStt, guard((n: unknown, m: unknown) => {
      const [node, model] = validate.nodeSttModel(n, m);
      return b.nodeSttAction(node, "cancel", model);
    }));
  handle(CH.removeNodeStt, guard((n: unknown, m: unknown) => b.removeNodeStt(...validate.nodeSttModel(n, m))));
  on(CH.setDraft, (e, c, t) => {
    if (!validSender(e.senderFrame, d.app)) return;
    try {
      const [chat, text] = validate.setDraft(c, t);
      d.drafts.set(key(chat), text);
    } catch {
      // An invalid draft is dropped.
    }
  });
  on(CH.rcReply, (e, id, reply) => {
    if (!validSender(e.senderFrame, d.app)) return;
    try {
      const [rid, r] = validate.rcReply(id, reply);
      d.rc?.reply(rid, r);
    } catch {
      // Invalid: dropped (the request times out).
    }
  });
  on(CH.rcState, (e, patch) => {
    if (!validSender(e.senderFrame, d.app)) return;
    try {
      const [p] = validate.rcState(patch);
      d.rc?.state?.(p);
    } catch {
      // Invalid: dropped.
    }
  });
  on(CH.rcHumanInput, (e) => {
    if (!validSender(e.senderFrame, d.app)) return;
    d.rc?.humanInput?.();
  });
  handle(
    CH.rcAnswer,
    guard((id: unknown, answer: unknown) => {
      const [qid, a] = validate.rcAnswer(id, answer);
      return d.rc?.answer?.(qid, a) ? ok(null) : refused(409, "the question was settled before");
    }),
  );
  on(CH.rcAnswerTyping, (e, id) => {
    if (!validSender(e.senderFrame, d.app)) return;
    if (typeof id === "string") d.rc?.answerTyping?.(id);
  });
  handle(CH.rcGetDrive, guard(() => d.rc?.drive?.() ?? EMPTY_RC_DRIVE));
  handle(
    CH.rcRespondConsent,
    guard((id: unknown, decision: unknown) => {
      const [pid, dec] = validate.rcConsent(id, decision);
      if (!d.rc?.respondConsent) return refused(404, "Remote control is not available");
      return d.rc.respondConsent(pid, dec) ? ok(null) : refused(404, "consent prompt already closed");
    }),
  );
  handle(
    CH.rcTakeOver,
    guard(() => {
      d.rc?.takeOver?.();
      return ok(null);
    }),
  );
  handle(
    CH.rcTour,
    guard((bot: unknown) => {
      const [name] = validate.rcTour(bot);
      d.rc?.tour?.(name);
      return ok(null);
    }),
  );
  handle(
    CH.rcResume,
    guard(() => {
      d.rc?.resume?.();
      return ok(null);
    }),
  );
  handle(
    CH.rcUndo,
    guard(async (changeId: unknown) => {
      const [cid] = validate.rcUndo(changeId);
      if (!d.rc?.undo) return refused(404, "Remote control is not available");
      const r = await d.rc.undo(cid);
      return r.ok ? ok(null) : refused(409, "could not undo change");
    }),
  );
  on(CH.focusHost, (e) => {
    if (!validSender(e.senderFrame, d.app)) return;
    d.focusHost?.();
  });
  on(CH.setViewing, (e, ids) => {
    if (!validSender(e.senderFrame, d.app)) return;
    try {
      d.notify?.setViewing(...validate.viewing(ids));
    } catch {
      // Invalid: dropped.
    }
  });
  const noNotify = () => refused(404, "Notifications are not available in this build");
  handle(CH.notificationOffer, guard(() => (d.notify ? d.notify.offer() : noNotify())));
  handle(
    CH.takeOpenTarget,
    guard((id: unknown, connected: unknown): Result<OpenTarget | null> => {
      if (typeof id !== "string" || typeof connected !== "boolean") return refused(400, "a profile id and whether it is connected");
      return { ok: true, value: d.notify?.takeOpenTarget(id, connected) ?? null };
    }),
  );
  handle(CH.enableNotifications, guard(() => (d.notify ? d.notify.enable() : noNotify())));
  handle(
    CH.getNotificationRules,
    guard(async () => {
      const [subs, sinks] = await Promise.all([b.listSubscriptions(), b.listSinks()]);
      if (!subs.ok) return subs;
      if (!sinks.ok) return sinks;
      return ok({ subscriptions: subs.value, sinks: sinks.value });
    }),
  );
  handle(CH.setNotificationRule, guard((r: unknown) => b.setSubscription(...validate.rule(r))));
  handle(
    CH.removeNotificationRule,
    guard(async (t: unknown) => {
      const r = await b.removeSubscription(...validate.removeRule(t));
      return r.ok ? ok(null) : r;
    }),
  );
  handle(CH.setNotificationSink, guard((c: unknown) => b.setSink(...validate.sink(c))));
  handle(CH.openNotificationSettings, guard(() => (d.notify ? d.notify.openSettings() : noNotify())));
  const open = async (url: string): Promise<Result<null>> => {
    const no = externalRefusal(url, b.serverUrl);
    if (no) return refused(403, no);
    await d.openExternal(url);
    return { ok: true, value: null };
  };
  handle(CH.resolveRefs, guard((r: unknown) => b.resolveRefs(...validate.refs(r))));
  /** The Portal address of a ref (or of its home). */
  const portalAddress = async (r: string | undefined): Promise<Result<string>> => {
    const blob = r === undefined ? null : parseRef(r);
    if (blob?.kind === "blob") {
      // A blob opens only through a signed link, never `/b/<sha>` bare.
      if (!SHA256.test(blob.id)) return refused(400, `no blob for ${r}`);
      const link = await b.blobLink(blob.id);
      return link.ok ? { ok: true, value: b.serverUrl + link.value } : link;
    }
    const path = r === undefined ? "/" : portalPath(r);
    if (path === null) return refused(400, `no Portal page for ${r}`);
    return { ok: true, value: b.serverUrl + path };
  };
  handle(
    CH.openPortal,
    guard(async (ref: unknown) => {
      const at = await portalAddress(...validate.ref(ref));
      return at.ok ? open(at.value) : at;
    }),
  );
  handle(CH.openExternal, guard((u: unknown) => open(...validate.url(u))));
  handle(
    CH.copyText,
    guard((t: unknown): Result<null> => {
      const [text] = validate.copyText(t);
      if (!d.copy) return refused(404, "No clipboard in this build");
      d.copy(text);
      return { ok: true, value: null };
    }),
  );

  const originalOf = (link: MenuLink, media: PageMedia | null): Original | null => {
    if (link.item) {
      const { source, name } = link.item;
      if (source.startsWith("blob:")) return { from: "blob", sha256: source.slice(5), name };
      const u = new URL(source, "http://axe.invalid");
      const version = u.searchParams.get("version") ?? undefined;
      return { from: "doc", path: u.pathname.slice(3).split("/").map(decodeURIComponent).join("/"), version };
    }
    return media && d.fetchShown ? { from: "page", url: media.url, fetch: d.fetchShown } : null;
  };
  handle(CH.linkMenu, (e, ...args) =>
    guard(async (l: unknown): Promise<Result<LinkMenuPick | null>> => {
      const [link] = validate.menuLink(l);
      const { menu, copy, originals } = d;
      if (!menu || !copy) return refused(404, "No menu in this build");
      if (link.does) {
        const act = link.does.length ? ((await menu(actionEntries(link.does), link.at)) as ItemAction | null) : null;
        return { ok: true, value: act && { act } };
      }
      const media = link.clicked && e.sender ? ((await d.clicks?.take(e.sender.id)) ?? null) : null;
      const url = link.url ?? (link.ref === undefined ? mediaLink(media) : undefined);
      const entries = linkItems(link, media);
      if (!entries.length) return { ok: true, value: null };
      const act = await menu(entries, link.at);
      if (act === null) return { ok: true, value: null };
      if (act === "selected") {
        copy(link.selected ?? "");
        return { ok: true, value: null };
      }
      if (act === "open" || act === "pane") return { ok: true, value: { act, ...(link.clicked && url !== undefined ? { url } : {}) } };
      if (act === "image" || act === "save") {
        const from = originalOf(link, media);
        if (!from || !originals) return refused(404, "Nothing to copy or save");
        const done = await (act === "image" ? originals.copyImage(from) : originals.save(from, link.item?.kind ?? media?.kind ?? "file"));
        return { ok: true, value: { act, ...(done.ok ? {} : { error: done.error }) } };
      }
      // A chat has no Portal page: its ref is copied.
      const at: Result<string> = url !== undefined ? { ok: true, value: url } : hasPortalPage(link.ref!) ? await portalAddress(link.ref) : { ok: true, value: link.ref! };
      if (at.ok && act === "copy") copy(at.value);
      const done = at.ok && act === "browser" ? await open(at.value) : at;
      return { ok: true, value: { act, ...(done.ok ? {} : { error: done.error }) } };
    })(e, ...args),
  );

  // ---- profiles ----------------------------------------------------------

  const ok = <T>(value: T): Result<T> => ({ ok: true, value });
  const firstRun = P.firstRun ?? new FirstRun({ store: P.store, activator: P.activator, uiStates: d.uiStates, notify: P.notify });
  const viewOf = (id: string) => {
    const v = P.store.views().find((x) => x.id === id);
    if (!v) throw new ProfileStoreError(`no profile ${id}`);
    return v;
  };
  handle(CH.getProfiles, guard(() => profilesState(P.store, P.activator, P.settings)));
  handle(
    CH.createProfile,
    guard((p: unknown, activate: unknown) => {
      const [input] = validateProfile.create(p);
      const created = firstRun.create(input);
      if (input.node.joinCode) P.enroller?.offerCode(created.id, input.node.joinCode);
      P.notify();
      if (activate === true) void firstRun.replaceWith(created);
      return ok(viewOf(created.id));
    }),
  );
  handle(
    CH.updateProfile,
    guard(async (id: unknown, patch: unknown) => {
      const [pid, pt] = validateProfile.update(id, patch);
      const cur = P.store.get(pid);
      // A stored key never follows a profile to another server.
      if (cur?.server.mode === "remote" && pt.url !== undefined && !sameOrigin(pt.url, cur.server.url) && pt.apiKey === undefined && cur.server.tokenRef)
        return refused(400, "apiKey: enter the API key for the new server");
      const { removeNode, ...fields } = pt;
      const wasOn = P.store.get(pid)?.node.enabled === true;
      const prevServerUrl = cur ? serverUrlOf(cur) : undefined;
      P.store.update(pid, fields);
      P.notify();
      const authChanged = pt.url !== undefined || pt.apiKey !== undefined || pt.listen !== undefined;
      if (authChanged && d.browserViews) {
        await d.browserViews.clearProfileSession(pid, { serverUrl: prevServerUrl, revoke: true }).catch(() => {});
      }
      const reconnect = authChanged || pt.nodeEnabled !== undefined || pt.nodeKey !== undefined;
      const active = P.activator.state.activeId === pid;
      // Turned off: drained and stopped (the user chose it), kept enrolled
      // unless they also asked to remove it on the server.
      const off = pt.nodeEnabled === false;
      if (reconnect && active && !(off && removeNode)) void P.activator.reload(off ? "drain" : undefined);
      if (off && removeNode) {
        // Already off (a removal tried again): nothing to stop.
        if (active && wasOn) await P.activator.reload("drain");
        if (P.activator.runningIds.node === pid) return refused(409, P.activator.state.error ?? "the local node is still running");
        const err = await leave(pid);
        if (err) return err;
      }
      return ok(viewOf(pid));
    }),
  );
  /** Removes the profile's enrolled node on its server (its node stopped);
   * a refusal comes back as the reply. */
  const leave = async (pid: string): Promise<Result<never> | null> => {
    const p = P.store.get(pid);
    if (!p?.node.enrollment) return null;
    if (!P.enroller) return refused(404, "No node enrollment in this build");
    try {
      await P.enroller.remove(p);
    } catch (e) {
      P.notify();
      return refused(502, e instanceof Error ? e.message : String(e));
    }
    P.notify();
    return null;
  };
  handle(
    CH.deleteProfile,
    guard(async (id: unknown, o: unknown) => {
      const [pid] = validateProfile.id(id);
      const [opts] = validateProfile.leave(o);
      if (!P.store.get(pid)) return refused(404, `no profile ${pid}`);
      if (P.activator.state.activeId === pid || P.activator.state.target === pid) {
        const a = await P.activator.deactivate();
        // Its daemons would not stop: keep the profile rather than orphan them.
        if (a.activeId === pid) return refused(409, a.error ?? "the profile is still running");
      }
      // Removing it on the server failed: keep the profile (and its key) to try again.
      if (opts.removeNode) {
        const err = await leave(pid);
        if (err) return err;
      } else {
        const p = P.store.get(pid);
        if (p) P.enroller?.forget(p);
      }
      const removed = P.store.get(pid);
      const removedServerUrl = removed ? serverUrlOf(removed) : undefined;
      if (d.browserViews) {
        await d.browserViews.clearProfileSession(pid, { serverUrl: removedServerUrl, revoke: true }).catch(() => {});
      }
      P.store.remove(pid);
      d.terminals?.reconcile(pid, new Set());
      P.notify();
      return ok(null);
    }),
  );
  handle(
    CH.switchProfile,
    guard(async (id: unknown) => {
      const [pid] = validateProfile.id(id);
      if (!P.store.get(pid)) return refused(404, `no profile ${pid}`);
      return ok(await P.activator.switchTo(pid));
    }),
  );
  handle(CH.restartDaemons, guard(async () => ok(await P.activator.reload())));
  handle(CH.getPairing, guard(() => ok(P.pairing?.get() ?? null)));
  handle(
    CH.dismissPairing,
    guard(() => {
      P.pairing?.clear();
      // The app opened for the link: with it gone, this is a first run.
      if (!P.store.list().length) firstRun.start();
      return ok(null);
    }),
  );
  handle(CH.startSetup, guard(() => (firstRun.start() ? ok(null) : refused(409, "Axe is already set up"))));
  handle(
    CH.finishSetup,
    guard((id: unknown) => {
      firstRun.finish(...validateProfile.id(id));
      return ok(null);
    }),
  );
  handle(CH.pickFolder, guard(async () => (P.pickFolder ? ok({ path: await P.pickFolder() }) : refused(404, "No folder picker in this build"))));
  // One step from the link: Main trades its pairing code for a key, stores
  // it like a typed one and connects. The renderer names only whether to
  // run a node: the server and code are the link Main parsed. Any refusal
  // leaves the link open for the typed-key fallback.
  handle(
    CH.connectPairing,
    guard(async (o: unknown) => {
      const [node] = validate.connectPairing(o);
      const req = P.pairing?.get();
      if (!req?.pair) return refused(409, "No pairing link is waiting");
      if (!P.redeemPairing) return refused(404, "Pairing by link is not available in this build");
      const apiKey = await P.redeemPairing(req.server, req.pair);
      const [input] = validateProfile.create({
        name: req.host,
        server: { mode: "remote", url: req.server, apiKey },
        node: node ? { enabled: true, ...(req.code ? { joinCode: req.code } : {}) } : { enabled: false },
      });
      const created = firstRun.create(input);
      if (input.node.joinCode) P.enroller?.offerCode(created.id, input.node.joinCode);
      P.pairing?.clear();
      P.notify();
      void firstRun.replaceWith(created);
      return ok(viewOf(created.id));
    }),
  );
  handle(
    CH.testConnection,
    guard(async (t: unknown) => {
      const [q] = validateProfile.probe(t);
      const saved = q.profileId === undefined ? undefined : P.store.get(q.profileId);
      if (q.profileId !== undefined && !saved) return refused(404, `no profile ${q.profileId}`);
      const serverUrl = q.url ?? (saved ? serverUrlOf(saved) : undefined);
      if (!serverUrl) return refused(400, "url: a server URL");
      // A stored key only ever goes to its own server.
      const own = saved && sameOrigin(serverUrl, serverUrlOf(saved));
      if (saved && !own && q.apiKey === undefined) return refused(400, "apiKey: enter the API key for the new server");
      const bearerToken = q.apiKey ?? (own ? P.store.secret(saved.server.tokenRef) : undefined);
      return ok(await P.probe({ serverUrl, bearerToken }));
    }),
  );
  handle(
    CH.detectLocalServer,
    guard(async (l: unknown) => {
      const [listen] = validateProfile.listenOpt(l);
      return ok({ running: await P.detectLocal(listen ?? P.store.listen) });
    }),
  );
  handle(
    CH.setAppSettings,
    guard((patch: unknown) => {
      const [change] = validateProfile.app(patch);
      const value = P.settings.set(change);
      P.notify();
      if (change.sttModel !== undefined) d.localStt?.picked();
      P.settingsChanged?.();
      return ok(value);
    }),
  );
  handle(
    CH.revealDir,
    guard((id: unknown, part: unknown, what: unknown) => {
      const [pid, which, log] = validateProfile.part(id, part, what);
      const p = P.store.get(pid);
      const dir = which === "server" ? (p?.server.mode === "local" ? p.server.dir : undefined) : p?.node.dir;
      if (!dir) return refused(404, `no ${which} directory for that profile`);
      P.reveal(log ? logPlace(dir, which) : dir);
      return ok(null);
    }),
  );

  // ---- the axe command in PATH -------------------------------------------

  const cli = () => {
    if (!d.cli) throw new CliError("No axe command support in this build", 404);
    return d.cli;
  };
  handle(CH.getCli, guard(async () => ok(await cli().installer.inspect())));
  handle(CH.installCli, guard(async (o: unknown) => ok(await cli().installer.install(...validateInstall(o)))));
  handle(CH.repairCli, guard(async (o: unknown) => ok(await cli().installer.repair(...validateInstall(o)))));
  handle(
    CH.copyShellEnv,
    guard((id: unknown) => {
      const c = cli();
      const [pid] = validateProfile.id(id);
      const p = P.store.get(pid);
      if (!p) return refused(404, `no profile ${pid}`);
      const { text } = shellEnv(p, P.store.secret(p.server.tokenRef), c.profilesRoot);
      c.copy(text);
      return ok({ text });
    }),
  );
  handle(
    CH.copyPathLine,
    guard(async () => {
      const c = cli();
      const { pathLine } = await c.installer.inspect();
      c.copy(pathLine + "\n");
      return ok({ text: pathLine });
    }),
  );

  // ---- Desktop's own updates ---------------------------------------------

  const updates = () => {
    if (!d.updates) throw new UpdateError("No update support in this build", 404);
    return d.updates;
  };
  handle(CH.getUpdates, guard(() => updates().state));
  handle(CH.checkUpdates, guard(async () => ok(await updates().check())));
  handle(CH.downloadUpdate, guard(async () => (await updates().download(), ok(null))));
  handle(CH.installUpdate, guard(() => (updates().install(), ok(null))));
}
