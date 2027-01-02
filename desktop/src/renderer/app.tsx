/** The whole window, in three layers: the chrome (the strip on top with
 * the app's controls, and a thin frame), the workspace inset in it as a
 * card (the dot canvas today), and the companion of the active profile
 * above or beside the workspace (hud.tsx). ⌘K, Settings and the other app
 * dialogs come over all three. Until a profile is set up the first run
 * covers the workspace and the companion (`FirstRunWindow`).
 *
 * Remote control's driving indicator (the window frame, the centered chrome
 * pill with the last change, and the consent dialog) sits in the chrome strip
 * (`middle`) and over the root, fed by `useRcDrive`. */
import { Button, Dialog, ToastProvider, useToast } from "@axe-os/ui";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AxeApi } from "../shared/ipc";
import { AxeContext } from "./api";
import { ActivationBanner } from "./components/activation-banner";
import { CliBanner } from "./components/cli-path";
import { DotCanvas } from "./components/dot-canvas";
import { CanvasWorkspace, notifyCanvasBounds } from "./canvas/canvas-workspace";
import { LinkDispatchProvider } from "./canvas/link-context";
import { createWorkspaceStore, WorkspaceContext, useWorkspace, useWorkspaceStore, type WorkspaceStoreApi } from "./workspace-store";
import { FirstRunWindow, FoundAxe } from "./components/first-run";
import { Hud } from "./components/hud";
import { PairingDialog, usePairing } from "./components/pairing-dialog";
import { ProfileSetup } from "./components/profile-setup";
import { ProfileSwitcher } from "./components/profile-switcher";
import { placeOf, type SettingsPage, type SettingsSection } from "../shared/settings-sections";
import { SettingsDialog } from "./components/settings-dialog";
import { useSettingsRequest } from "./settings-request";
import { useVoiceSettingsRequest } from "./stt";
import {
  ChromeButton,
  ChromeDivider,
  CollapseGlyph,
  DockGlyph,
  ExpandGlyph,
  MoonGlyph,
  RestoreGlyph,
  SearchGlyph,
  SidebarGlyph,
  SunGlyph,
  TitleBar,
} from "./components/title-bar";
import { useFullExit, useWindowSize } from "./companion-motion";
import shell from "./components/shell.module.css";
import { workspaceInsets } from "./companion-geometry";
import { emitWorkspaceWidthDelta, isResizeDragging, onResizeDragEnd } from "./resize-drag";
import { PrivacyNotice } from "./components/privacy-notice";
import { ReportDialog } from "./components/report-dialog";
import { PrivacyProvider, usePrivacyActions, useProvidePrivacy } from "./privacy";
import type { ReportFrom } from "../shared/privacy";
import { CardStack } from "./components/card-stack";
import { NotifyOffer } from "./components/notify-offer";
import { UpdateBanner, UpdateRequired, useUpdates } from "./components/update-banner";
import banners from "./components/activation-banner.module.css";
import { clampInboxRailWidth, clampRailWidth, clampWidth, createHud, FULL_RAIL_MIN_WIDTH, HudContext, useHud, useHudStore, type HudStore } from "./hud-store";
import { shortcutKeycap } from "../shared/shortcuts";
import { createDraftStore, DraftContext, ProfileIdContext, useDraftStore, type DraftStoreApi } from "./draft-store";
import { useAxe } from "./api";
import { INBOX_RAIL_WIDTH, RAIL_WIDTH, SIDE_WIDTH, type ProfileView } from "../shared/profiles";
import { ProfilesContext, useProfiles, useTheme } from "./profiles";
import { useWindowState } from "./window-state";
import { microphone, RecorderContext, type Recorder } from "./recorder";
import { RcPointer } from "./components/rc-point";
import { RcQuestions } from "./components/rc-question";
import { useRcUi } from "./rc-ui";
import { companionPatch, parseUiState, pickUiState } from "./ui-state";
import { useOverlayCoversCanvas } from "./native-occlusion";
import { clickOnModifiedEnter, replayAppKey } from "./key-scope";
import { findKeys } from "./find/find";
import { isRunnable, runCommand, type CommandWindow, type RunnableCommand } from "./commands";
import { CanvasLayouts } from "./components/canvas-layouts";
import { openLayout } from "./layouts";
import { reloadMismatchedPanes } from "./canvas/store-widgets";
import { revealCanvas } from "./link-router";
import type { CommandId } from "../shared/commands";
import { useOpenTargets } from "./open-targets";
import { RcConsentDialog, RcDrivePill, RcRing, useRcDrive } from "./components/rc-drive";

export function Providers({
  api,
  hud,
  workspace,
  drafts,
  recorder = microphone,
  children,
}: {
  api: AxeApi;
  hud?: HudStore;
  workspace?: WorkspaceStoreApi;
  drafts?: DraftStoreApi;
  recorder?: Recorder;
  children: React.ReactNode;
}) {
  const [store] = useState(() => hud ?? createHud());
  const [ws] = useState(() => workspace ?? createWorkspaceStore());
  const [draftStore] = useState(() => drafts ?? createDraftStore());
  return (
    <AxeContext.Provider value={api}>
      <HudContext.Provider value={store}>
        <DraftContext.Provider value={draftStore}>
          <WorkspaceContext.Provider value={ws}>
            <PrivacyProvider>
            <ToastProvider errorAction={<ReportError />}>
              <ProfileLinks>
                <RecorderContext.Provider value={recorder}>{children}</RecorderContext.Provider>
              </ProfileLinks>
            </ToastProvider>
            </PrivacyProvider>
          </WorkspaceContext.Provider>
        </DraftContext.Provider>
      </HudContext.Provider>
    </AxeContext.Provider>
  );
}

/** On an error message: a report of it. */
function ReportError() {
  const { report, canReport } = usePrivacyActions();
  return canReport ? (
    <Button data-control="report-problem" data-command="report.problem" variant="ghost" onClick={() => report(null)}>
      Report…
    </Button>
  ) : null;
}

/** The frame: the chrome strip, the workspace card (the canvas) and what
 * comes over them. The workspace yields room to a docked companion. */
function Frame({
  start,
  middle,
  end,
  cards,
  theme = "dark",
  showCanvas = false,
  profileId = null,
  flashedPaneIds,
  canvasLoading = false,
  children,
}: {
  start?: React.ReactNode;
  middle?: React.ReactNode;
  end?: React.ReactNode;
  cards?: React.ReactNode;
  theme?: "dark" | "light";
  showCanvas?: boolean;
  profileId?: string | null;
  flashedPaneIds?: ReadonlySet<string>;
  canvasLoading?: boolean;
  children: React.ReactNode;
}) {
  const store = useHudStore();
  const form = useHud((s) => s.form);
  const side = useHud((s) => s.side);
  const resizing = useHud((s) => s.resizing);
  const windowState = useWindowState();
  const workspaceRef = useRef<HTMLElement>(null);
  const lastInsetsRef = useRef<{ left: number; right: number } | null>(null);
  const panes = useWorkspaceStore();

  // ⌘F and its keys, for the chat, the focused pane and the preview above them.
  const canvasForm = useRef({ form, canvas: false });
  useLayoutEffect(() => {
    canvasForm.current = { form, canvas: showCanvas && !canvasLoading };
  });
  // Once, and before the effects that listen for Esc: a key replayed from a web
  // page (`replayAppKey`) reaches the window's listeners in the order they came.
  useLayoutEffect(
    () =>
      findKeys(() => {
        const { form, canvas } = canvasForm.current;
        return { form, paneId: canvas ? (panes.getState().focusedPaneId ?? null) : null };
      }),
    [panes],
  );

  useLayoutEffect(() => {
    const apply = (width: number, notifyDelta: boolean) => {
      const i = workspaceInsets(form, side, width);
      const prev = lastInsetsRef.current;
      lastInsetsRef.current = i;
      const ws = workspaceRef.current;
      if (ws) {
        ws.style.left = `${i.left}px`;
        ws.style.right = `${i.right}px`;
      }
      if (notifyDelta && prev && form === "side") {
        const deltaW = prev.left + prev.right - (i.left + i.right);
        if (deltaW !== 0) emitWorkspaceWidthDelta(deltaW);
      }
    };
    apply(store.getState().width, false);
    let lastWidth = store.getState().width;
    return store.subscribe((state) => {
      if (state.width !== lastWidth) {
        lastWidth = state.width;
        apply(state.width, true);
      }
    });
  }, [store, form, side]);

  return (
    <div
      className={shell.root}
      data-form={form}
      data-side={side}
      data-resizing={resizing || undefined}
      data-fullscreen={windowState.fullscreen ? "true" : undefined}
    >
      <TitleBar
        start={start}
        middle={middle}
        end={end}
        fullscreen={windowState.fullscreen}
        trafficLightsInset={windowState.trafficLightsInset}
      />
      <main
        ref={workspaceRef}
        className={shell.workspace}
        data-testid="workspace"
        aria-label="Workspace"
        // The chat on the other side moves the canvas without a new size: its native panes follow.
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget) notifyCanvasBounds();
        }}
      >
        {showCanvas ? <CanvasWorkspace theme={theme} profileId={profileId} flashedPaneIds={flashedPaneIds} loading={canvasLoading} /> : <DotCanvas />}
      </main>
      {cards}
      {children}
    </div>
  );
}

/** The active profile's companion side, docked width, and full-area sidebar width, into the store. */
function useClientSettings(p: ProfileView | undefined) {
  const store = useHudStore();
  const side = p?.client.companionSide ?? "right";
  const width = p?.client.sideWidth ?? SIDE_WIDTH.default;
  const railWidth = p?.client.railWidth ?? RAIL_WIDTH.default;
  const inboxRailWidth = p?.client.inboxRailWidth ?? INBOX_RAIL_WIDTH.default;
  useEffect(() => {
    store.setState({
      side,
      width: clampWidth(width),
      railWidth: clampRailWidth(railWidth),
      inboxRailWidth: clampInboxRailWidth(inboxRailWidth),
    });
  }, [store, side, width, railWidth, inboxRailWidth]);
}

function ProfileLinks({ children }: { children: React.ReactNode }) {
  const profiles = useProfiles();
  return (
    <ProfilesContext.Provider value={profiles}>
      <LinkDispatchProvider>{children}</LinkDispatchProvider>
    </ProfilesContext.Provider>
  );
}

function Shell() {
  const api = useAxe();
  const store = useHudStore();
  const draftStore = useDraftStore();
  const workspace = useWorkspaceStore();
  const state = useContext(ProfilesContext);
  const updates = useUpdates();
  const [pairing, donePairing] = usePairing();
  const [settings, setSettings] = useState(false);
  // Settings mounts afresh on each open, on the active profile.
  const [opened, setOpened] = useState(0);
  // An open Settings moves to the section asked for, its unsaved edits kept.
  const [target, setTarget] = useState<{ section?: SettingsSection; page?: SettingsPage["page"] }>({});
  const openAt = useCallback((at?: SettingsSection, page?: SettingsPage["page"]) => {
    // ⌘K would stay open under the dialog.
    if (store.getState().cmdk) store.getState().setCmdk(false);
    // Bots, Nodes, Runtimes or Routing asked for again starts at its list, not at the page left open.
    setTarget({ section: at, ...(at === "runtimes" || at === "bots" || at === "nodes" || at === "routing" ? { page: page ?? { k: "list" } } : {}) });
    setSettings((wasOpen) => {
      if (!wasOpen) setOpened((n) => n + 1);
      return true;
    });
  }, [store]);
  const heldRef = useRef(false);
  /** A runtime's login is open there. */
  const loginRef = useRef(false);
  const onHeld = useCallback((held: boolean, login: boolean) => {
    heldRef.current = held;
    loginRef.current = login;
  }, []);
  /** The Settings section on screen (undefined: open, not on one yet; null: closed). */
  const shownSectionRef = useRef<SettingsSection | null | undefined>(null);
  /** Settings for remote control: `close` is refused while the owner has unsaved edits there. */
  const rcSettings = useMemo(
    () => ({
      open: (name: string) => {
        const at = placeOf(name);
        if (loginRef.current || !at) return false;
        shownSectionRef.current = at.section;
        openAt(at.section, at.page);
        return true;
      },
      close: () => {
        if (heldRef.current) return false;
        shownSectionRef.current = null;
        setSettings(false);
        return true;
      },
      current: () => shownSectionRef.current,
    }),
    [openAt],
  );
  /** The Settings section shown last (persisted per profile with the companion, `ui-state.ts`). */
  const lastSectionRef = useRef<SettingsSection | null>(null);
  const [lastSection, setLastSection] = useState<SettingsSection | null>(null);
  const onSectionChange = useCallback((at: SettingsSection) => {
    lastSectionRef.current = at;
    setLastSection(at);
  }, []);
  useEffect(() => {
    shownSectionRef.current = settings ? (lastSectionRef.current ?? undefined) : null;
  }, [settings, lastSection]);
  const [reporting, setReporting] = useState<{ from: ReportFrom; n: number } | null>(null);
  const report = useCallback((from: ReportFrom) => {
    // Over Settings the dialog would be a second one: it takes its place.
    setSettings(false);
    store.getState().setCmdk(false);
    setReporting((r) => r ?? { from, n: Date.now() });
  }, [store]);
  useEffect(() => api.privacy.onReport(() => report(null)), [api, report]);
  useProvidePrivacy(useMemo(() => ({ report, settings: () => openAt("privacy"), canReport: true }), [report, openAt]));
  // The voice menu's "Manage models…".
  useVoiceSettingsRequest(useCallback(() => openAt("voice"), [openAt]));
  // A runtime to fix, a node or runtime of the Fleet widget.
  useSettingsRequest(useCallback((at) => openAt(at.section, at.page), [openAt]));
  // App chords pressed in a focused web or widget pane (⌘K and friends).
  useEffect(() => api.onAppKey?.((ev) => replayAppKey(ev)), [api]);
  useEffect(() => clickOnModifiedEnter(), []);
  const [adding, setAdding] = useState(false);
  /** The first run ended on an Axe that was on this Mac already: said until dismissed. */
  const [found, setFound] = useState(false);
  const onFound = useCallback(() => setFound(true), []);
  /** The profile whose saved view state is applied (below). */
  const [hydratedProfileId, setHydratedProfileId] = useState<string | null>(null);
  const activeId = state?.activation.activeId;
  const activeProfileKey = activeId ?? "none";
  useLayoutEffect(() => {
    draftStore.getState().setActiveProfile(activeProfileKey);
  }, [draftStore, activeProfileKey]);
  const workspaceLoading = !!activeId && hydratedProfileId !== activeId;
  /** Settings was asked for before the section shown last was known. */
  const wantsLastRef = useRef(false);
  /** Settings on the section shown last; open already, it stays as it is (unsaved edits too). */
  const openSettings = useCallback(() => {
    if (settings) return;
    if (!state || workspaceLoading) wantsLastRef.current = true;
    else openAt(lastSectionRef.current ?? undefined);
  }, [settings, state, workspaceLoading, openAt]);
  // Native menu actions: Settings… (the section shown last), Check for Updates… (Updates).
  useEffect(() => api.onOpenSettings((at) => (at ? openAt(at) : openSettings())), [api, openAt, openSettings]);
  const toast = useToast();
  /** Runs a command of the shared list (shared/commands.ts): the title bar and ⌘K. */
  const command = useMemo(() => {
    const window: CommandWindow = { api, hud: store, workspace, openSettings: openAt };
    return (id: CommandId, layout?: string) => {
      if (isRunnable(id)) runCommand(id satisfies RunnableCommand, window);
      else if (id === "layouts.open" && layout !== undefined)
        void openLayout(api, workspace, layout).then((r) => {
          if (!r.ok) toast.error("Could not open the layout", r.error.message);
          else revealCanvas(store);
        });
    };
  }, [api, store, workspace, openAt, toast]);
  const active = state?.profiles.find((p) => p.id === activeId);
  const form = useHud((s) => s.form);
  const fullExit = useFullExit(form);
  const side = useHud((s) => s.side);
  const cmdk = useHud((s) => s.cmdk);
  /** While the tour runs, no offer comes between. */
  const touring = useHud((s) => !!s.tour?.on);
  const layoutsOpen = useHud((s) => s.layouts);
  const railCollapsed = useHud((s) => s.railCollapsed);
  const narrowRailOpen = useHud((s) => s.narrowRailOpen);
  const win = useWindowSize();
  const isNarrowFull = win.w < FULL_RAIL_MIN_WIDTH;
  const railVisible = form === "full" && (isNarrowFull ? narrowRailOpen : !railCollapsed);
  const preview = useHud((s) => s.preview);
  // A switch away from an active profile drops that profile's chat, ⌘K and
  // preview. The first activation (profiles loading, or the first run's
  // profile) has nothing to drop, so ⌘K opened meanwhile stays open.
  const lastActive = useRef(activeId);
  useEffect(() => {
    const before = lastActive.current;
    if (before === activeId) return;
    lastActive.current = activeId;
    if (!before) return;
    store.setState({
      chatId: null,
      threadId: null,
      threadDraft: null,
      threadFocus: false,
      composerFocus: null,
      reply: null,
      titlePopoverOpen: false,
      tour: null,
      layouts: false,
      cmdk: false,
      cmdkIntent: null,
      cmdkNewTab: false,
      preview: null,
    });
  }, [activeId, store]);

  // Hydrate and persist per-profile canvas layout/config/UI state and the
  // companion's view state (`ui-state.ts`) via Main. The companion mounts
  // only once both are applied, so a reload never shows the default form first.
  const saveUiRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!activeId) {
      workspace.getState().reset();
      store.getState().clearCmdkIntent();
      return;
    }
    let live = true;
    let hydrated = false;
    let lastUi = "";
    void Promise.all([
      Promise.resolve(api.getWorkspace?.()).catch(() => null),
      Promise.resolve(api.getUiState?.()).catch(() => null),
    ]).then(([saved, savedUi]) => {
      if (!live) return;
      workspace.getState().hydrate(saved ?? null);
      void reloadMismatchedPanes(api, workspace, saved, () => live);
      store.getState().clearCmdkIntent();
      const ui = parseUiState(savedUi);
      if (ui) store.setState(companionPatch(ui));
      lastSectionRef.current = ui?.settingsSection ?? null;
      setLastSection(lastSectionRef.current);
      lastUi = JSON.stringify(pickUiState(store.getState(), lastSectionRef.current));
      hydrated = true;
      setHydratedProfileId(activeId);
      if (wantsLastRef.current) {
        wantsLastRef.current = false;
        openAt(lastSectionRef.current ?? undefined);
      }
    });
    const saveUi = () => {
      const next = pickUiState(store.getState(), lastSectionRef.current);
      const encoded = JSON.stringify(next);
      if (encoded === lastUi) return;
      lastUi = encoded;
      api.setUiState?.(next);
    };
    const unsubHud = store.subscribe((cur, prev) => {
      if (!hydrated || cur === prev) return;
      saveUi();
    });
    saveUiRef.current = () => {
      if (hydrated) saveUi();
    };
    let dirtyWorkspace = false;
    const unsub = workspace.subscribe((cur, prev) => {
      if (!hydrated) return;
      if (
        cur.tabs !== prev.tabs ||
        cur.activeTabId !== prev.activeTabId ||
        cur.tabRail !== prev.tabRail ||
        cur.root !== prev.root ||
        cur.panes !== prev.panes ||
        cur.focusedPaneId !== prev.focusedPaneId ||
        cur.lastActivePaneId !== prev.lastActivePaneId ||
        cur.zoomedPaneId !== prev.zoomedPaneId ||
        cur.removedWidgets !== prev.removedWidgets
      ) {
        if (isResizeDragging()) {
          dirtyWorkspace = true;
        } else {
          dirtyWorkspace = false;
          api.setWorkspace?.(cur.serialize());
        }
      }
    });
    const unsubDragEnd = onResizeDragEnd(() => {
      if (!hydrated || !dirtyWorkspace) return;
      dirtyWorkspace = false;
      api.setWorkspace?.(workspace.getState().serialize());
    });
    return () => {
      live = false;
      unsub();
      unsubHud();
      unsubDragEnd();
      saveUiRef.current = () => {};
    };
  }, [activeId, api, workspace, store, openAt]);
  useEffect(() => saveUiRef.current(), [lastSection]);
  useOpenTargets(activeId && !workspaceLoading ? activeId : null, useCallback(() => setSettings(false), []));
  const resolvedTheme = useTheme(state?.app.theme);
  useClientSettings(active);
  useRcUi(api, store, activeId ?? undefined, workspace, rcSettings, draftStore);
  const { drive, flashTarget, flashedPaneIds } = useRcDrive();
  // Layer-3/4 modal & floating-overlay occlusion guard for native `WebContentsView`s:
  // Native Electron views paint above DOM, so hide them whenever a modal dialog,
  // menu/popover, RC consent prompt, lightbox, ⌘K search, or floating/full companion
  // covers the canvas. DOM dialogs and menus count only when rendered over the canvas
  // (native-occlusion.ts). Only attach the DOM observer while a browser pane is mounted
  // so chat-heavy views incur zero MutationObserver overhead.
  const hasNativeChildPane = useWorkspace((s) =>
    s.tabs.some((tab) =>
      Object.values(tab.panes).some((p) => {
        if (p.widgetId === "axe.browser") return true;
        const reg = s.registry.get(p.widgetId);
        return reg?.manifest.source === "store";
      }),
    ),
  );
  const domOverlayOpen = useOverlayCoversCanvas(hasNativeChildPane);
  const upperModalOccluding =
    !activeId ||
    cmdk ||
    layoutsOpen ||
    settings ||
    adding ||
    !!reporting ||
    !!pairing ||
    !!drive.prompt;
  const nativeChildOccluded =
    upperModalOccluding ||
    form === "full" ||
    fullExit ||
    !!preview ||
    (hasNativeChildPane && domOverlayOpen);
  useEffect(() => {
    api.browserSetOccluded?.(nativeChildOccluded);
    api.widgetSetOccluded?.(nativeChildOccluded);
  }, [api, nativeChildOccluded]);
  const panes = { hasPanes: hasNativeChildPane, panesShown: !nativeChildOccluded };
  if (!state) return <Frame>{null}</Frame>;
  const pair = pairing && <PairingDialog key={`${pairing.server} ${pairing.pair ?? pairing.code ?? ""}`} req={pairing} keyStore={state.keyStore} onDone={donePairing} />;
  const reportDialog = reporting && <ReportDialog key={reporting.n} from={reporting.from} onClose={() => setReporting(null)} />;
  const newProfile = (
    <Dialog open={adding} onOpenChange={setAdding} title="New Profile" description="It becomes the active profile; the current one stops.">
      <ProfileSetup keyStore={state.keyStore} onDone={() => setAdding(false)} />
    </Dialog>
  );
  const settingsDialog = (
    <SettingsDialog key={opened} open={settings} onOpenChange={setSettings} state={state} updates={updates} target={target} onSectionChange={onSectionChange} onHeld={onHeld} />
  );
  // One tree for the first run and the workspace: what is open over them
  // (Settings, a report, the profile menu) stays as it is, typed text too,
  // when a first run ends or gives way to another profile.
  const firstRun = !state.profiles.length || !!active?.setup;
  const isFull = form === "full";
  const isHidden = form === "hidden";
  const searchKey = shortcutKeycap("search");
  const visibilityKey = shortcutKeycap("toggleChatVisibility");
  const layoutKey = shortcutKeycap("toggleChatLayout");
  return (
    <ProfileIdContext.Provider value={activeProfileKey}>
      <Frame
      theme={resolvedTheme}
      showCanvas={!firstRun && !!activeId}
      profileId={firstRun ? null : (activeId ?? null)}
      flashedPaneIds={flashedPaneIds}
      canvasLoading={workspaceLoading}
      middle={
        !firstRun && (
          <div className={banners.pills}>
            <RcDrivePill drive={drive} />
            <ActivationBanner state={state} onSettings={openSettings} />
            {!state.activation.error && <CliBanner />}
            <UpdateBanner state={updates} />
          </div>
        )
      }
      start={
        !firstRun &&
        activeId && (
          <>
            {isFull && (
              <ChromeButton
                label={railVisible ? "Hide chat list" : "Show chat list"}
                pressed={railVisible}
                onClick={() => command("sidebar.toggle")}
                command="sidebar.toggle"
                testId="chat-list-toggle"
              >
                <SidebarGlyph />
              </ChromeButton>
            )}
            <ChromeButton label={`Search (${searchKey})`} pressed={cmdk} onClick={() => command("search.toggle")} command="search.toggle" testId="chrome-search">
              <SearchGlyph />
            </ChromeButton>
          </>
        )
      }
      end={
        <>
          {(!firstRun || state.profiles.length > 1) && <ProfileSwitcher state={state} onNew={() => setAdding(true)} onSettings={openSettings} />}
          {!firstRun && (
            <ChromeButton
              label={resolvedTheme === "light" ? "Switch to dark theme" : "Switch to light theme"}
              onClick={() => command("theme.toggle")}
              command="theme.toggle"
              testId="chrome-theme"
            >
              {resolvedTheme === "light" ? <MoonGlyph /> : <SunGlyph />}
            </ChromeButton>
          )}
          {!firstRun && activeId && (
            <>
              <ChromeDivider />
              <ChromeButton
                label={isFull ? `Side chat (${layoutKey})` : `Full-area chat (${layoutKey})`}
                onClick={() => command("chat.layout")}
                command="chat.layout"
                testId="chrome-chat-layout"
              >
                {isFull ? <RestoreGlyph /> : <ExpandGlyph />}
              </ChromeButton>
              <ChromeButton
                label={isHidden ? `Show chat (${visibilityKey})` : `Hide chat (${visibilityKey})`}
                onClick={() => command("chat.visibility")}
                command="chat.visibility"
                testId={isHidden ? "chrome-chat-show" : "chrome-chat-hide"}
              >
                {isHidden ? <DockGlyph side={side} /> : <CollapseGlyph />}
              </ChromeButton>
            </>
          )}
        </>
      }
      cards={
        <>
        <CardStack hasPanes={!firstRun && panes.hasPanes} panesShown={!firstRun && panes.panesShown}>
          <UpdateRequired state={updates} />
          {!firstRun && found && (
            <FoundAxe
              data-command="setup.finish"
              onClose={() => setFound(false)}
              onChange={() => {
                setFound(false);
                setAdding(true);
              }}
            />
          )}
          {!firstRun && !isFull && !touring && <NotifyOffer profile={activeId ?? null} />}
          {!firstRun && activeId && !workspaceLoading && <PrivacyNotice key={activeId} driven={drive.driver !== null || drive.watcher !== null || !!drive.prompt} />}
        </CardStack>
        {!firstRun && <RcPointer {...panes} stopped={!!drive.takenOver || !state.app.rc.enabled} />}
        {!firstRun && <RcQuestions {...panes} questions={drive.questions} />}
        </>
      }
    >
      {firstRun && <FirstRunWindow state={state} onFound={onFound} />}
      {!firstRun && activeId && !workspaceLoading && (
        <Hud
          key={activeId}
          profileId={activeId}
          theme={resolvedTheme}
          previewOccluded={upperModalOccluding}
          onSettings={(at, page) => (at ? openAt(at, page) : openSettings())}
          onCommand={command}
          local={active?.server.mode === "local"}
          nodeRunning={state.activation.node === "running"}
          ownNode={active?.node.enrollment?.name ?? null}
          onWidth={(w) => void api.updateProfile(activeId, { sideWidth: w })}
          onRailWidth={(w) => void api.updateProfile(activeId, { railWidth: w })}
          onInboxRailWidth={(w) => void api.updateProfile(activeId, { inboxRailWidth: w })}
          drive={drive}
          flashCompanion={flashTarget === "companion" && form === "side"}
          notice={!touring && <NotifyOffer profile={activeId} inline />}
        />
      )}
      {!firstRun && activeId && <CanvasLayouts />}
      {settingsDialog}
      {pair}
      {newProfile}
      {reportDialog}
      {!firstRun && <RcConsentDialog drive={drive} />}
      {/* The docked chat and a pane flash by themselves; any other change is the window's. */}
      {!firstRun && <RcRing drive={drive} flash={flashTarget === "companion" ? form !== "side" : flashTarget === "window" && !flashedPaneIds.size} />}
    </Frame>
    </ProfileIdContext.Provider>
  );
}

export function App(props: { api: AxeApi; hud?: HudStore; workspace?: WorkspaceStoreApi; drafts?: DraftStoreApi; recorder?: Recorder }) {
  return (
    <Providers {...props}>
      <Shell />
    </Providers>
  );
}
