/**
 * The one boundary between the sandboxed renderer and Main: channel names,
 * the typed API the preload exposes as `window.axe`, the result envelope
 * (errors keep their HTTP status across IPC), and the runtime validators
 * Main runs on every payload before it touches the network or the disk.
 * No tokens, server URLs with credentials, or Node handles ever cross it.
 */
import { botNameProblem, CHAT_PAGE_MAX, RESOLVE_CAP, ROLE_CAP, type ChatEditBody, type MessageEditBody, type Result, type NotificationSink, type Subscription, type Attachment, type BotSummary, type Chat, type ChatMessage, type ChatPage, type ChatQuery, type ChatSearchKind, type FormState, type FormSubmitted, type NewBot, type NodeSummary, type ResolvedRef, type RuntimesView, type WebLogin } from "./api-types";
import type { BotEdit, NewRule, PinSetBody } from "@axe-os/api-types";
import type { BotExpect, HubAction, HubActionResult, RunKey, SyncState, TelegramEdit, TouchScope, ViewPatch, ViewSnapshot, ViewSpec } from "@axe-os/data-hub";
export type { SyncState };
import type { CliInstallOptions, CliInstallResult, CliStatus } from "./cli";
import type { DocCommentWrite, DocCommentResult } from "@axe-os/client-core/doc-comments";
import { CHANNELS, type RuleChannel } from "@axe-os/client-core/routing";
import { type BridgeEvent, type ConnState, type ConnStatus, type NoticeInput, PIN_SIZES, pinSizes, tooLarge, type WidgetManifest } from "@axe-os/client-core";
import type { RuleBody, RuleTarget } from "./notify-rules";
import type { RcAnswer, RcConsentDecision, RcDriveView, RcError, RcUiCall, RcUiReply } from "./rc";
import type { Activation, AppSettings, AppSettingsPatch, NewProfile, NodeLeave, PairingRequest, ProbeResult, ProfilePatch, ProfilesState, ProfileView } from "./profiles";
import type { UpdateState } from "./updates";
import { LINK_TOO_LONG, MAX_WEB_URL } from "./browser";
import type { BrowserBounds, BrowserEvent, BrowserMountOptions, BrowserNavAction, BrowserNavigateTarget, BrowserPaneState } from "./browser";
import type { WindowWidget, WidgetRequest } from "./widget-window";
import type { WidgetBounds, WidgetEvent, WidgetMountOptions, WidgetPaneDiagnostics, WidgetPaneState } from "./widget-sandbox";
import { MODEL_ID, NODE_NAME, type LocalStt, type SttView } from "./stt";
import type { ChatShortcutCommand, TabNumber } from "./shortcuts";
import type { PrivacyApi } from "./privacy";
import type { SettingsSection } from "./settings-sections";
import type { TelemetryNote } from "./telemetry-note";
import type { TerminalCall, TerminalEvent } from "./terminal";
import { LIVE_ID, MAX_LIVE_CHUNK, MAX_VOICE_BYTES, PCM_MIME, VOICE_LANGUAGES, type LiveText, type Transcribed, type VoiceAudio, type VoiceLanguage } from "./voice";

export type { MessageEditBody, Result };

/** The connection as the renderer sees it. */
export type { ConnState, ConnStatus };

export type WindowState = {
  /** Whether the native window is currently in OS fullscreen mode. */
  fullscreen: boolean;
  /** Whether the chrome strip must reserve leading space for macOS traffic lights. */
  trafficLightsInset: boolean;
};

/** Whose placement to read: a bot's next wake or a task. */
export type PlacementOf = { bot: string; /** Its runs on one channel only. */ channel?: RuleChannel } | { task: number };

/** A chat to open in the window: a thread opens over its parent. */
export type ChatTarget = { chatId: number; threadId: number | null };
/** What a clicked notification opens: a chat in the main chat, a server notice, or any other ref by the click rule. */
export type OpenTarget =
  | ({ kind: "chat" } & ChatTarget)
  | { kind: "ref"; ref: string }
  | { kind: "notice"; notice: NoticeInput }
  | { kind: "inbox" };

/** What to find in a native view: `step` 0 starts anew, 1 and -1 go to the next and the previous match. */
export type FindInView = { text: string; step: 0 | 1 | -1 };
/** `current` counts from 1. */
export type FoundInView = { paneId: string; current: number; total: number };
/** The longest words to find. */
const MAX_FIND = 1000;

export type AxeApi = {
  widgetWindows?(profile: string): Promise<string[]>;
  syncWidgetWindow?(profile: string, paneId: string, widget: WindowWidget | null, open: boolean): void;
  onWidgetRequest?(cb: (event: { profile: string; paneId: string; request: WidgetRequest }) => void): () => void;
  onWindowWidget?(cb: (widget: WindowWidget) => void): () => void;
  widgetRequest?(request: WidgetRequest): void;
  /** The shells of the Terminal panes (`shared/terminal.ts`). */
  terminal?(paneId: string, call: TerminalCall): void;
  onTerminal?(cb: (event: TerminalEvent) => void): () => void;
  getState(): Promise<ConnState>;
  onState(cb: (s: ConnState) => void): () => void;
  getSyncState?(): Promise<SyncState>;
  onSyncState?(cb: (s: SyncState) => void): () => void;
  networkChanged?(): void;
  getWindowState?(): Promise<WindowState>;
  onWindowState?(cb: (s: WindowState) => void): () => void;
  onChatEvent(cb: (e: BridgeEvent) => void): () => void;
  // Main-hosted data hub (packages/data-hub): bounded per-view subscriptions.
  hubSubscribe(view: ViewSpec): Promise<Result<{ subId: string; rev: number; snapshot: ViewSnapshot }>>;
  hubUnsubscribe(subId: string): void;
  hubSetPaused?(subId: string, paused: boolean): void;
  hubTouch(scope: TouchScope, opts?: { force?: boolean }): void;
  hubAction<A extends HubAction>(action: A): Promise<HubActionResult<A>>;
  hubResync(subId: string): Promise<Result<{ rev: number; snapshot: ViewSnapshot }>>;
  onHubPatch(cb: (patch: ViewPatch) => void): () => void;
  getWorkspace?(): Promise<unknown | null>;
  setWorkspace?(state: unknown | null): void;
  /** Per-profile companion/view state (`src/renderer/ui-state.ts`), kept by Main across reload and relaunch. */
  getUiState?(): Promise<unknown | null>;
  setUiState?(state: unknown | null): void;
  /** The active profile's saved canvas layouts (renderer/layouts.ts owns their shape). */
  getLayouts?(): Promise<unknown | null>;
  setLayouts?(state: unknown): Promise<Result<null>>;
  // Main-managed isolated WebContentsView browser panes (`axe.browser`, Phase 2).
  browserMount?(paneId: string, opts: BrowserMountOptions): Promise<Result<BrowserPaneState>>;
  browserNavigate?(paneId: string, target: BrowserNavigateTarget): Promise<Result<BrowserPaneState>>;
  browserAction?(paneId: string, action: BrowserNavAction): Promise<Result<BrowserPaneState>>;
  browserSetBounds?(paneId: string, bounds: BrowserBounds, visible: boolean): void;
  browserSetZoom?(paneId: string, zoomFactor: number): Promise<Result<BrowserPaneState>>;
  browserDestroy?(paneId: string): void;
  browserSetOccluded?(occluded: boolean): void;
  onBrowserEvent?(cb: (event: BrowserEvent) => void): () => void;
  /** Find in a pane's native view (web page or generated widget). `null` ends it; `focus`: the view takes the keyboard back. */
  findInView?(paneId: string, req: FindInView | null, focus?: boolean): Promise<Result<null>>;
  onFoundInView?(cb: (event: FoundInView) => void): () => void;
  // Main-managed isolated WebContentsView Tier-2 generated widgets (Phase 3).
  widgetLoadManifest?(manifestRef: string): Promise<Result<WidgetManifest>>;
  widgetMount?(paneId: string, opts: WidgetMountOptions): Promise<Result<WidgetPaneState>>;
  /** Live sandbox diagnostics for a pane; `null` when Main has no view mounted for it. */
  widgetInspect?(paneId: string): Promise<Result<WidgetPaneDiagnostics | null>>;
  widgetUpdateConfig?(paneId: string, next: { configRev: number; config: Record<string, unknown>; bindings: Record<string, unknown> }): void;
  widgetUpdateEnv?(paneId: string, patch: { theme?: "dark" | "light"; reducedMotion?: boolean; focused?: boolean; visible?: boolean }): void;
  widgetSetBounds?(paneId: string, bounds: WidgetBounds, visible: boolean): void;
  widgetDestroy?(paneId: string): void;
  widgetSetOccluded?(occluded: boolean): void;
  /** Where a view above the panes (main/cards-view.ts) lies in the window; null hides it. */
  cardsPlace?(frame: CardsFrame, bounds: BrowserBounds | null): void;
  onWidgetEvent?(cb: (event: WidgetEvent) => void): () => void;
  retry(): Promise<Result<null>>;
  listChats(): Promise<Result<Chat[]>>;
  /** A page of chats by last activity whose title or bot matches `q`. */
  pageChats(q: ChatQuery): Promise<Result<ChatPage>>;
  pairChat(bot: string): Promise<Result<Chat>>;
  /** The server's bots (`GET /api/bots`), archived ones included. */
  listBots(): Promise<Result<BotSummary[]>>;
  /** Creates a bot (`POST /api/bots`); the server places it on a node. */
  createBot(bot: NewBot): Promise<Result<BotSummary>>;
  // Onboarding (a server with no bot yet): read the nodes and runtimes, add
  // and install a runtime, log it in. A login's secret never crosses as
  // text: the renderer seals it to the node's key and sends the sealed reply.
  /** The enrolled nodes (`GET /api/nodes`) and whether each is connected. */
  listNodes(): Promise<Result<NodeSummary[]>>;
  getRuntimes(): Promise<Result<RuntimesView>>;
  addRuntime(harness: string): Promise<Result<{ runtime: string }>>;
  installRuntime(target: string): Promise<Result<null>>;
  /** `POST /api/runtimes/<name>/login` with `"via": "web"`. */
  loginRuntime(name: string, how: { method: string; provider?: string }): Promise<Result<WebLogin>>;
  /** `POST /api/forms/<form>/submit` with a `sealed.v1.<form>.…` reply. */
  submitForm(form: string, sealed: string): Promise<Result<FormSubmitted>>;
  /** `GET /api/forms/<form>`: its state, or `null` once the server forgot it. */
  getForm(form: string): Promise<Result<FormState>>;
  /** `GET /api/runtime-config?bot=|?task=`: the reply whose `plan` and
   * `tuples` are the placement (decode with `placementFrom` from `@axe-os/ui`). */
  getPlacement(of: PlacementOf): Promise<Result<unknown>>;
  listMessages(chatId: number, q: { after?: number; before?: number; limit?: number }): Promise<Result<ChatMessage[]>>;
  /** `replyTo`: a message of the same chat this one quotes (`reply_to`). */
  sendMessage(m: { chatId: number; text: string; refs?: string[]; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }): Promise<Result<ChatMessage>>;
  editMessage(chatId: number, msgId: number, body: MessageEditBody): Promise<Result<ChatMessage>>;
  openThread(chatId: number, msgId: number): Promise<Result<Chat>>;
  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string): Promise<Result<ChatMessage>>;
  markRead(chatId: number, seq: number): Promise<Result<null>>;
  uploadBlob(f: { name: string; mime: string; bytes: Uint8Array }): Promise<Result<Attachment>>;
  getDraft(chatId: number): Promise<string>;
  setDraft(chatId: number, text: string): void;
  /** Resolves typed refs (`GET /api/refs?ids=`) for chips and cards. */
  resolveRefs(refs: string[]): Promise<Result<ResolvedRef[]>>;
  /** Transcribes a voice recording on this Mac (the bundled `axe
   * transcribe`); sends nothing. 404 without a bundled axe. */
  transcribe(a: VoiceAudio): Promise<Result<Transcribed>>;
  /** Kills the transcription in progress (its `axe` child, or the live one). */
  cancelTranscribe(): Promise<Result<null>>;
  /** Text while the user speaks (`hasLiveText` models): starts recording `id`,
   * takes its audio as it is recorded (`PCM_MIME`), and ends with its final text. */
  startLive(id: string): Promise<Result<null>>;
  liveAudio(id: string, pcm: Uint8Array): void;
  endLive(id: string): Promise<Result<Transcribed>>;
  onLiveText(cb: (t: LiveText) => void): () => void;
  /** The window was closed (hidden): voice input stops. */
  onWindowClosed(cb: () => void): () => void;
  // Speech-to-text models (shared/stt.ts). This Mac's, for voice input
  // (the bundled `axe stt … --local`): a download's progress shows in
  // `getLocalStt` (`onLocalStt` says when to read it again).
  getLocalStt(): Promise<Result<LocalStt>>;
  onLocalStt(cb: () => void): () => void;
  installLocalStt(model: string): Promise<Result<null>>;
  cancelLocalStt(model: string): Promise<Result<null>>;
  removeLocalStt(model: string): Promise<Result<null>>;
  /** A node's, on the active profile's server (`/api/nodes/<name>/stt*`). */
  getNodeStt(node: string): Promise<Result<SttView>>;
  /** Sets a node's model (`null`: the default); the node downloads it if missing. */
  setNodeStt(node: string, model: string | null): Promise<Result<SttView>>;
  installNodeStt(node: string, model: string): Promise<Result<null>>;
  cancelNodeStt(node: string, model: string): Promise<Result<null>>;
  removeNodeStt(node: string, model: string): Promise<Result<null>>;
  /** Opens a typed ref (`task:42`) in the Portal, or the Portal home. */
  openPortal(ref?: string): Promise<Result<null>>;
  docComment(write: DocCommentWrite): Promise<Result<DocCommentResult>>;
  openExternal(url: string): Promise<Result<null>>;
  /** Puts `text` on the system clipboard through Main: the renderer's own
   * `navigator.clipboard` is refused by Main's permission handler. */
  copyText(text: string): Promise<Result<null>>;
  /** The system menu of what was right-clicked. Main copies, saves, or opens a
   * link in the browser; `open`, `pane` (Open in canvas) and the actions of
   * `does` are the caller's. Null when nothing was picked. */
  linkMenu(link: MenuLink): Promise<Result<LinkMenuPick | null>>;
  /** The renderer URL of a blob, served by Main with the token attached. */
  blobUrl(sha256: string): string;
  /** A blob as text, for a preview (at most `MAX_BLOB_TEXT` bytes): the renderer's CSP refuses to fetch `blobUrl`. */
  blobText(sha256: string): Promise<Result<string>>;
  /** Where Main serves the frame a stored HTML page is shown in (main/html-frame.ts). */
  htmlFrameUrl(nonce: string): string | undefined;

  // Profiles (shared/profiles.ts): redacted views out, keys in once.
  getProfiles(): Promise<ProfilesState>;
  onProfiles(cb: (s: ProfilesState) => void): () => void;
  /** Saves a profile (its keys encrypted in Main) and, with `activate`, switches to it. */
  createProfile(p: NewProfile, activate: boolean): Promise<Result<ProfileView>>;
  /** The first run (`main/profile/first-run.ts`): starts Axe on this Mac, or
   * again after it failed. */
  startSetup(): Promise<Result<null>>;
  /** The first run of profile `id` is over. */
  finishSetup(id: string): Promise<Result<null>>;
  /** The system's folder picker: the folder's path, or null when closed. */
  pickFolder(): Promise<Result<{ path: string | null }>>;
  updateProfile(id: string, patch: ProfilePatch): Promise<Result<ProfileView>>;
  /** Deletes a profile; its enrolled local node stays enrolled on the
   * server unless `removeNode`. */
  deleteProfile(id: string, o?: NodeLeave): Promise<Result<null>>;
  switchProfile(id: string): Promise<Result<Activation>>;
  /** Restarts the active profile's local daemons (asking first when its
   * node has active runs): the core-update banner's "Restart now". */
  restartDaemons(): Promise<Result<Activation>>;
  /** The `axe-desktop://connect` link waiting for an answer (pushed with `onPairing`). */
  getPairing(): Promise<Result<PairingRequest | null>>;
  onPairing(cb: (p: PairingRequest) => void): () => void;
  /** Done with the link (connected or cancelled). */
  dismissPairing(): Promise<Result<null>>;
  /** Connects the waiting link's server in one step: Main trades its
   * pairing code for this Mac's own API key and creates (and activates) the
   * remote profile, with a local node when `node`. A refusal (used or
   * expired code, an older server) leaves the link for a typed key. */
  connectPairing(o: { node: boolean }): Promise<Result<ProfileView>>;
  /** A connection test against a typed URL and key, or a saved profile's (its key stays in Main). */
  testConnection(t: { url?: string; apiKey?: string; profileId?: string }): Promise<Result<ProbeResult>>;
  /** Whether an axe server already answers on a loopback address. */
  detectLocalServer(listen?: string): Promise<Result<{ running: boolean }>>;
  setAppSettings(patch: AppSettingsPatch): Promise<Result<AppSettings>>;
  /** Shows a profile's allocated server or node directory in the file manager; `log`: the folder with its log. */
  revealDir(id: string, part: "server" | "node", what?: "log"): Promise<Result<null>>;

  // The `axe` command in PATH (shared/cli.ts).
  /** Every `axe` the shell sees, classified; read again on each call. */
  getCli(): Promise<Result<CliStatus>>;
  /** Links the bundled `axe` (never over a manual one unless `replaceManual`). */
  installCli(o?: CliInstallOptions): Promise<Result<CliInstallResult>>;
  /** Points stale links at this app's `axe`. */
  repairCli(o?: CliInstallOptions): Promise<Result<{ repaired: string[]; failed: { path: string; error: string }[]; status: CliStatus }>>;
  /** Copies a profile's `export AXE_SERVER=… AXE_CONFIG=… AXE_TOKEN_FILE=…` lines (never the key). */
  copyShellEnv(id: string): Promise<Result<{ text: string }>>;
  /** Copies the line that puts `~/.local/bin` on PATH (Desktop never edits a shell profile). */
  copyPathLine(): Promise<Result<{ text: string }>>;

  // Desktop's own updates (shared/updates.ts): no URL crosses, Main opens it.
  getUpdates(): Promise<UpdateState>;
  onUpdates(cb: (s: UpdateState) => void): () => void;
  /** Checks the update channel now. */
  checkUpdates(): Promise<Result<UpdateState>>;
  /** "Download DMG ↗": opens the offered `.dmg` in the browser. */
  downloadUpdate(): Promise<Result<null>>;
  /** "Restart to install" (a signed build with the update downloaded). */
  installUpdate(): Promise<Result<null>>;

  // The owner's notifications (Main shows them; the server decides which).
  /** The chats the window shows (a thread and its parent; none collapsed):
   * Main keeps banners quiet for them while the window is focused. */
  setViewing(chatIds: number[]): void;
  /** A notification was clicked: `takeOpenTarget` has what to open. */
  onOpenTarget(cb: () => void): () => void;
  /** Takes the clicked notification's target, once; null when there is none or it still waits (for the connection). */
  takeOpenTarget(profileId: string, connected: boolean): Promise<Result<OpenTarget | null>>;
  /** A native menu item asked to open Settings: on a section, or (`null`) on the one shown last. */
  onOpenSettings(cb: (section: SettingsSection | null) => void): () => void;
  /** Canonical close-active-pane command from Main (native File -> Close Pane, Cmd/Ctrl-W, or focused child view). */
  onCloseActivePane?(cb: (cmd: CloseActivePaneCommand) => void): () => void;
  /** Canonical new-tab command from Main (native File -> New Tab, Cmd/Ctrl-T, or focused child view). */
  onNewTab?(cb: (cmd: NewTabCommand) => void): () => void;
  /** Canonical app-scoped chat visibility/layout shortcut from Main (host window or focused child view). */
  onChatShortcut?(cb: (cmd: ChatShortcutEvent) => void): () => void;
  /** Canonical select-canvas-tab command from Main (Cmd/Ctrl+1..9 in the host window or a focused child view). */
  onSelectTab?(cb: (cmd: SelectTabCommand) => void): () => void;
  /** An app chord Main claimed from a focused child view, to replay as a window `keydown`. */
  onAppKey?(cb: (ev: AppKeyEvent) => void): () => void;
  /** Moves native Electron keyboard focus back to the host window (e.g. when opening chat from a focused browser WebContentsView). */
  focusHost?(): void;

  // Remote control: Main's RcHost asks the window to read or apply a
  // validated request (main/rc/rc-host.ts), pushes drive/consent state,
  // and accepts the owner's consent, takeover, resume, undo and input signals.
  onRcCall(cb: (id: number, call: RcUiCall) => void): () => void;
  rcReply(id: number, reply: RcUiReply): void;
  rcState(patch: Record<string, unknown>): void;
  getRcDrive(): Promise<RcDriveView>;
  onRcDrive(cb: (view: RcDriveView) => void): () => void;
  rcRespondConsent(id: string, decision: RcConsentDecision): Promise<Result<null>>;
  rcTakeOver(): Promise<Result<null>>;
  /** The owner started or continued the tour: `bot` may control the window
   * until it is over (`null`), at most an hour. Screenshots are not included. */
  rcTour(bot: string | null): Promise<Result<null>>;
  rcResume(): Promise<Result<null>>;
  rcUndo(changeId?: number): Promise<Result<null>>;
  rcHumanInput(): void;
  /** Answers a question of `axe rc ask`, or dismisses it (null). 409: it was settled before. */
  rcAnswer(id: string, answer: RcAnswer): Promise<Result<null>>;
  /** The owner types in a question's text field. */
  rcAnswerTyping(id: string): void;
  /** Whether to offer notifications: the owner, connected, with no
   * subscriptions yet and the card not dismissed on this Mac. */
  /** `later`: not yet, ask again after a bot's answer or a task. */
  notificationOffer(): Promise<Result<{ offer: boolean; later?: boolean }>>;
  /** Writes the quiet default subscriptions and shows one confirming
   * banner (macOS then asks to allow notifications). */
  enableNotifications(): Promise<Result<null>>;
  /** The owner's subscriptions and delivery subscribers on the active profile's server. */
  getNotificationRules(): Promise<Result<{ subscriptions: Subscription[]; sinks: NotificationSink[] }>>;
  setNotificationRule(rule: RuleBody): Promise<Result<Subscription>>;
  removeNotificationRule(target: RuleTarget): Promise<Result<null>>;
  setNotificationSink(change: SinkChange): Promise<Result<NotificationSink>>;
  /** macOS System Settings → Notifications (allow, banners, Focus). */
  openNotificationSettings(): Promise<Result<null>>;
  /** One thing the window saw, for the local activity log (`telemetry.ts`). */
  telemetry(note: TelemetryNote): void;
  /** What is sent, and problem reports (`privacy.ts`). */
  privacy: PrivacyApi;
};

export type { SettingsSection };

/** Canonical close-active-pane command dispatched from Main to the renderer. */
export type CloseActivePaneCommand = {
  source: "menu" | "shortcut" | "child-view";
  /** Active profile at dispatch time (prevents cross-profile closure during switch). */
  profileId: string | null;
  /** Pane ID when dispatched from a focused child WebContentsView (browser or generated widget). */
  targetPaneId?: string;
};

/** Canonical new-tab command dispatched from Main to the renderer. */
export type NewTabCommand = {
  source: "menu" | "shortcut" | "child-view";
  /** Active profile at dispatch time (prevents cross-profile creation during switch). */
  profileId: string | null;
};

/** Canonical select-canvas-tab command (Cmd/Ctrl+1..9) dispatched from Main to the renderer. */
export type SelectTabCommand = {
  /** 1-8 select that tab; 9 selects the last tab. */
  tab: TabNumber;
  source: "shortcut" | "child-view";
  /** Active profile at dispatch time (prevents cross-profile switching during a profile switch). */
  profileId: string | null;
};

/** Canonical app-scoped chat visibility/layout shortcut dispatched from Main to the renderer. */
/** An app chord pressed in a focused child view (web page, Control Plane,
 * generated widget) that Main claimed for the app (`isChildViewAppKey`);
 * the renderer replays it as a window `keydown` (task 4282). */
export type AppKeyEvent = {
  key: string;
  code: string;
  meta: boolean;
  control: boolean;
  shift: boolean;
  alt: boolean;
  repeat: boolean;
};

export type ChatShortcutEvent = {
  command: ChatShortcutCommand;
  source: "shortcut" | "child-view";
};

/** A delivery subscriber change: Desktop on or off; Telegram's bot and delay. */
export type SinkChange = { sink: "desktop" | "telegram"; enabled?: boolean; config?: NotificationSink["config"] };

/** The `window.open` names of the views above the native panes (main/cards-view.ts), lowest first; the only windows the renderer may open. */
export const CARDS_FRAMES = ["axe-point", "axe-question", "axe-cards"] as const;
export type CardsFrame = (typeof CARDS_FRAMES)[number];

export const CH = {
  widgetWindows: "axe:widget-windows",
  syncWidgetWindow: "axe:sync-widget-window",
  windowWidget: "axe:window-widget",
  widgetRequest: "axe:widget-request",
  terminal: "axe:terminal",
  terminalEvent: "axe:terminal-event",
  getState: "axe:get-state",
  state: "axe:state",
  getSyncState: "axe:get-sync-state",
  syncState: "axe:sync-state",
  networkChanged: "axe:network-changed",
  getWindowState: "axe:get-window-state",
  windowState: "axe:window-state",
  event: "axe:event",
  hubSubscribe: "axe:hub-subscribe",
  hubUnsubscribe: "axe:hub-unsubscribe",
  hubSetPaused: "axe:hub-set-paused",
  hubTouch: "axe:hub-touch",
  hubAction: "axe:hub-action",
  hubResync: "axe:hub-resync",
  hubPatch: "axe:hub-patch",
  getWorkspace: "axe:get-workspace",
  setWorkspace: "axe:set-workspace",
  getUiState: "axe:get-ui-state",
  setUiState: "axe:set-ui-state",
  getLayouts: "axe:get-layouts",
  setLayouts: "axe:set-layouts",
  browserMount: "axe:browser-mount",
  browserNavigate: "axe:browser-navigate",
  browserAction: "axe:browser-action",
  browserSetBounds: "axe:browser-set-bounds",
  browserSetZoom: "axe:browser-set-zoom",
  browserDestroy: "axe:browser-destroy",
  browserSetOccluded: "axe:browser-set-occluded",
  browserEvent: "axe:browser-event",
  findInView: "axe:find-in-view",
  foundInView: "axe:found-in-view",
  widgetLoadManifest: "axe:widget-load-manifest",
  widgetMount: "axe:widget-mount",
  widgetInspect: "axe:widget-inspect",
  widgetUpdateConfig: "axe:widget-update-config",
  widgetUpdateEnv: "axe:widget-update-env",
  widgetSetBounds: "axe:widget-set-bounds",
  widgetDestroy: "axe:widget-destroy",
  widgetSetOccluded: "axe:widget-set-occluded",
  cardsPlace: "axe:cards-place",
  widgetEvent: "axe:widget-event",
  retry: "axe:retry",
  listChats: "axe:list-chats",
  pageChats: "axe:page-chats",
  pairChat: "axe:pair-chat",
  listBots: "axe:list-bots",
  createBot: "axe:create-bot",
  listNodes: "axe:list-nodes",
  getRuntimes: "axe:get-runtimes",
  addRuntime: "axe:add-runtime",
  installRuntime: "axe:install-runtime",
  loginRuntime: "axe:login-runtime",
  submitForm: "axe:submit-form",
  getForm: "axe:get-form",
  getPlacement: "axe:get-placement",
  listMessages: "axe:list-messages",
  sendMessage: "axe:send-message",
  editMessage: "axe:edit-message",
  openThread: "axe:open-thread",
  pressButton: "axe:press-button",
  markRead: "axe:mark-read",
  uploadBlob: "axe:upload-blob",
  getDraft: "axe:get-draft",
  setDraft: "axe:set-draft",
  resolveRefs: "axe:resolve-refs",
  transcribe: "axe:transcribe",
  cancelTranscribe: "axe:cancel-transcribe",
  startLive: "axe:start-live",
  liveAudio: "axe:live-audio",
  endLive: "axe:end-live",
  liveText: "axe:live-text",
  windowClosed: "axe:window-closed",
  getLocalStt: "axe:get-local-stt",
  localStt: "axe:local-stt",
  installLocalStt: "axe:install-local-stt",
  cancelLocalStt: "axe:cancel-local-stt",
  removeLocalStt: "axe:remove-local-stt",
  getNodeStt: "axe:get-node-stt",
  setNodeStt: "axe:set-node-stt",
  installNodeStt: "axe:install-node-stt",
  cancelNodeStt: "axe:cancel-node-stt",
  removeNodeStt: "axe:remove-node-stt",
  openPortal: "axe:open-portal",
  docComment: "axe:doc-comment",
  openExternal: "axe:open-external",
  copyText: "axe:copy-text",
  linkMenu: "axe:link-menu",
  blobText: "axe:blob-text",
  getProfiles: "axe:get-profiles",
  profiles: "axe:profiles",
  createProfile: "axe:create-profile",
  startSetup: "axe:start-setup",
  finishSetup: "axe:finish-setup",
  pickFolder: "axe:pick-folder",
  updateProfile: "axe:update-profile",
  deleteProfile: "axe:delete-profile",
  switchProfile: "axe:switch-profile",
  restartDaemons: "axe:restart-daemons",
  getPairing: "axe:get-pairing",
  pairing: "axe:pairing",
  dismissPairing: "axe:dismiss-pairing",
  connectPairing: "axe:connect-pairing",
  testConnection: "axe:test-connection",
  detectLocalServer: "axe:detect-local-server",
  setAppSettings: "axe:set-app-settings",
  revealDir: "axe:reveal-dir",
  getCli: "axe:get-cli",
  installCli: "axe:install-cli",
  repairCli: "axe:repair-cli",
  copyShellEnv: "axe:copy-shell-env",
  copyPathLine: "axe:copy-path-line",
  getUpdates: "axe:get-updates",
  updates: "axe:updates",
  checkUpdates: "axe:check-updates",
  downloadUpdate: "axe:download-update",
  installUpdate: "axe:install-update",
  setViewing: "axe:set-viewing",
  openTarget: "axe:open-target",
  takeOpenTarget: "axe:take-open-target",
  openSettings: "axe:open-settings",
  closeActivePane: "axe:close-active-pane",
  newTab: "axe:new-tab",
  chatShortcut: "axe:chat-shortcut",
  selectTab: "axe:select-tab",
  focusHost: "axe:focus-host",
  appKey: "axe:app-key",
  rcCall: "axe:rc-call",
  rcReply: "axe:rc-reply",
  rcState: "axe:rc-state",
  rcGetDrive: "axe:rc-get-drive",
  rcDrive: "axe:rc-drive",
  rcRespondConsent: "axe:rc-respond-consent",
  rcTakeOver: "axe:rc-take-over",
  rcTour: "axe:rc-tour",
  rcResume: "axe:rc-resume",
  rcUndo: "axe:rc-undo",
  rcHumanInput: "axe:rc-human-input",
  rcAnswer: "axe:rc-answer",
  rcAnswerTyping: "axe:rc-answer-typing",
  notificationOffer: "axe:notification-offer",
  enableNotifications: "axe:enable-notifications",
  getNotificationRules: "axe:get-notification-rules",
  setNotificationRule: "axe:set-notification-rule",
  removeNotificationRule: "axe:remove-notification-rule",
  setNotificationSink: "axe:set-notification-sink",
  openNotificationSettings: "axe:open-notification-settings",
  telemetry: "axe:telemetry",
  privacyState: "axe:privacy-state",
  privacySet: "axe:privacy-set",
  privacyTold: "axe:privacy-told",
  privacySample: "axe:privacy-sample",
  privacyRecorded: "axe:privacy-recorded",
  openReport: "axe:open-report",
  keepReport: "axe:keep-report",
  issueReport: "axe:issue-report",
  listReports: "axe:list-reports",
  removeReport: "axe:remove-report",
  reportError: "axe:report-error",
  report: "axe:report",
} as const;

/** Events a notification rule may name (task, chat, service, routine). */
export const RULE_EVENTS = ["new", "pending", "blocked", "escalated", "done", "message", "mention", "observed", "started", "stopped", "failed", "crash_loop", "run_finished", "fired"];

export const BLOB_SCHEME = "axe-blob";
export const blobUrl = (sha256: string) => `${BLOB_SCHEME}://blob/${sha256}`;
/** The most a text or HTML blob preview reads. */
export const MAX_BLOB_TEXT = 16 << 20;

export const HTML_FRAME_SCHEME = "axe-html";
export const htmlFrameUrl = (nonce: string) => `${HTML_FRAME_SCHEME}://frame/?n=${nonce}`;

// ---- validators ------------------------------------------------------

/** What was right-clicked. A link: an address as written, or an axe ref (`task:42`). */
export type MenuLink = {
  url?: string;
  ref?: string;
  /** A picture or file of the server that the app shows: `blob:<sha256>`, or a doc's page (`/d/<path>[?version=]`). */
  item?: MenuItem;
  /** Something in a stored HTML page: Main knows which picture was clicked. */
  clicked?: true;
  /** The item is what this place shows, so opening it here says nothing. */
  shown?: "preview" | "pane";
  /** The text selected over it. */
  selected?: string;
  /** A message, a code block, a chat in the list, a canvas tab or a pane: what can be done with it here. */
  does?: ItemAction[];
  /** Where to open the menu, when the keyboard asked for it (else at the pointer). */
  at?: [x: number, y: number];
};
/** What can be done with a message, a code block, a chat in the list, a canvas tab or a pane; `main/context-menu.ts` has the words and the order. */
export const ITEM_ACTIONS = ["code", "open", "botSettings", "splitRight", "splitDown", "zoom", "restore", "window", "pinPhone", "unpinPhone", "reply", "thread", "text", "markRead", "markUnread", "rename", "pauseBot", "resumeBot", "stopBot", "renameBot", "archiveBot", "archive", "unarchive", "edit", "delete", "close"] as const;
export type ItemAction = (typeof ITEM_ACTIONS)[number];
export type MenuItem = { kind: "image" | "file"; source: string; name?: string };
/** What was picked; `url`: the clicked picture's own address, for `open` and `pane`; `error`: why it did not work. */
export type LinkMenuPick = { act: "pane" | "browser" | "image" | "save" | "copy" | ItemAction; url?: string; error?: string };

export class InvalidPayload extends Error {}

const id = (v: unknown, what: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new InvalidPayload(`${what}: a positive integer`);
  return v;
};
const optId = (v: unknown, what: string) => (v === undefined ? undefined : id(v, what));
/** The most a Copy puts on the clipboard, in characters (a message is far smaller). */
export const MAX_COPY = 1 << 20;
const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== "string" || v.length > max) throw new InvalidPayload(`${what}: a string of at most ${max} characters`);
  return v;
};
/** A web link: one over the limit is refused in words a person can read. */
const webUrl = (v: unknown): string => {
  if (typeof v !== "string") throw new InvalidPayload("url: a string");
  if (v.length > MAX_WEB_URL) throw new InvalidPayload(LINK_TOO_LONG);
  return v;
};
const TASKS_LIST_SORTS = new Set(["updated", "created", "id"]);
/** A `tasks.list` view spec: optional server filters, search, sort and limit. */
const tasksListSpec = (r: Record<string, unknown>): Extract<ViewSpec, { kind: "tasks.list" }> => {
  const opt = (k: "state" | "owner" | "label" | "node" | "repo" | "q", max: number) => {
    const v = r[k] === undefined ? undefined : text(r[k], k, max);
    return v ? { [k]: v } : {};
  };
  if (r.sort !== undefined && (typeof r.sort !== "string" || !TASKS_LIST_SORTS.has(r.sort))) {
    throw new InvalidPayload("sort: updated, created or id");
  }
  if (r.limit !== undefined && (typeof r.limit !== "number" || !Number.isSafeInteger(r.limit) || r.limit < 1 || r.limit > 5000)) {
    throw new InvalidPayload("limit: an integer from 1 to 5000");
  }
  return {
    kind: "tasks.list",
    ...opt("state", 32),
    ...opt("owner", 128),
    ...opt("label", 128),
    ...opt("node", 128),
    ...opt("repo", 128),
    ...opt("q", 256),
    ...(r.sort !== undefined ? { sort: r.sort as "updated" | "created" | "id" } : {}),
    ...(r.limit !== undefined ? { limit: r.limit as number } : {}),
  };
};
/** A run: its id and whose list it is from. Store widgets written before bot runs give the id alone: a task run. */
const runKey = (r: Record<string, unknown>): RunKey => {
  if (r.source !== undefined && r.source !== "task" && r.source !== "bot") throw new InvalidPayload("source: task or bot");
  return { source: r.source ?? "task", runId: id(r.runId, "runId") };
};

/** A `runs.list` view spec: optional source, live and limit. */
const runsListSpec = (r: Record<string, unknown>): Extract<ViewSpec, { kind: "runs.list" }> => {
  if (r.source !== undefined && r.source !== "task" && r.source !== "bot") throw new InvalidPayload("source: task or bot");
  if (r.live !== undefined && typeof r.live !== "boolean") throw new InvalidPayload("live: boolean");
  if (r.limit !== undefined && (typeof r.limit !== "number" || !Number.isSafeInteger(r.limit) || r.limit < 1 || r.limit > 1000)) {
    throw new InvalidPayload("limit: an integer from 1 to 1000");
  }
  return {
    kind: "runs.list",
    ...(r.source !== undefined ? { source: r.source as "task" | "bot" } : {}),
    ...optText(r, ["bot", "context"], 128),
    ...(r.live ? { live: true } : {}),
    ...(r.limit !== undefined ? { limit: r.limit as number } : {}),
  };
};
/** An `asks.list` view spec: optional window start, unrated, bot and label. */
const asksListSpec = (r: Record<string, unknown>): Extract<ViewSpec, { kind: "asks.list" }> => {
  if (r.unrated !== undefined && typeof r.unrated !== "boolean") throw new InvalidPayload("unrated: boolean");
  const opt = (k: "since" | "bot" | "label", max: number) => {
    const v = r[k] === undefined ? undefined : text(r[k], k, max);
    return v ? { [k]: v } : {};
  };
  return { kind: "asks.list", ...opt("since", 64), ...(r.unrated ? { unrated: true } : {}), ...opt("bot", 128), ...opt("label", 128) };
};
/** Optional text fields of a view spec, dropped when empty. */
const optText = (r: Record<string, unknown>, keys: readonly string[], max: number): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = r[k] === undefined ? undefined : text(r[k], k, max);
    if (v) out[k] = v;
  }
  return out;
};
const NODE_METRICS_RANGES = ["1h", "6h", "24h", "7d", "14d", "30d"] as const;
/** The read-only operations views: services, a service's log, node metrics, goals and routines. */
const opsViewSpec = (r: Record<string, unknown>): ViewSpec | null => {
  switch (r.kind) {
    case "services.list":
      return { kind: "services.list", ...optText(r, ["owner", "label"], 128) };
    case "service.logs": {
      const name = text(r.name, "name", 128);
      if (!name) throw new InvalidPayload("name: required");
      if (r.lines !== undefined && (typeof r.lines !== "number" || !Number.isSafeInteger(r.lines) || r.lines < 1 || r.lines > 2000)) {
        throw new InvalidPayload("lines: an integer from 1 to 2000");
      }
      return { kind: "service.logs", name, ...(r.lines !== undefined ? { lines: r.lines as number } : {}) };
    }
    case "node.metrics": {
      if (r.range !== undefined && !(NODE_METRICS_RANGES as readonly unknown[]).includes(r.range)) {
        throw new InvalidPayload(`range: one of ${NODE_METRICS_RANGES.join(", ")}`);
      }
      return {
        kind: "node.metrics",
        ...optText(r, ["node"], 128),
        ...(r.range !== undefined ? { range: r.range as (typeof NODE_METRICS_RANGES)[number] } : {}),
      };
    }
    case "goals.list":
      return { kind: "goals.list", ...optText(r, ["state", "bot", "label"], 128) };
    case "routines.list":
      return { kind: "routines.list", ...optText(r, ["owner", "label"], 128) };
    case "routine.tasks":
      return { kind: "routine.tasks", routineId: id(r.routineId, "routineId") };
    default:
      return null;
  }
};
const record = (v: unknown, what: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new InvalidPayload(`${what}: an object`);
  return v as Record<string, unknown>;
};

export const TEXT_CAP = 32 * 1024;
/** Draft wire strings can include mentions and uploaded attachment metadata on top of `TEXT_CAP`. */
export const DRAFT_WIRE_CAP = TEXT_CAP + 8 * 1024;
export const KEY_CAP = 128;
const SHA = /^[0-9a-f]{64}$/;
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+(;[ a-z0-9=._+-]+)*$/i;

function attachment(v: unknown): Attachment {
  const a = record(v, "attachment");
  if (typeof a.sha256 !== "string" || !SHA.test(a.sha256)) throw new InvalidPayload("attachment.sha256: 64 hex digits");
  const out: Attachment = { sha256: a.sha256, name: text(a.name, "attachment.name", 255) };
  if (a.mime !== undefined && a.mime !== null) {
    if (typeof a.mime !== "string" || !MIME.test(a.mime)) throw new InvalidPayload("attachment.mime: a mime type");
    out.mime = a.mime;
  }
  if (a.size !== undefined && a.size !== null) {
    if (typeof a.size !== "number" || !Number.isSafeInteger(a.size) || a.size < 0) throw new InvalidPayload("attachment.size");
    out.size = a.size;
  }
  return out;
}

/** A harness, runtime or provider name, as a URL path segment. */
const name = (v: unknown, what: string) => {
  const n = text(v, what, 64);
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(n)) throw new InvalidPayload(`${what}: a name`);
  return n;
};
/** The node a change names, when it names one. */
const onNode = (v: unknown): { node?: string } => (v === undefined ? {} : { node: validate.nodeStt(v)[0] });
/** The bot a view or a change names. */
const botName = (v: unknown, what: string) => {
  const n = text(v, what, 40);
  if (botNameProblem(n)) throw new InvalidPayload(`${what}: a bot name`);
  return n;
};
const optBool = (r: Record<string, unknown>, keys: readonly string[]): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  for (const k of keys) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== "boolean") throw new InvalidPayload(`${k}: boolean`);
    out[k] = r[k];
  }
  return out;
};
const required = (v: unknown, what: string, max: number) => {
  const s = text(v, what, max);
  if (!s.trim()) throw new InvalidPayload(`${what}: required`);
  return s;
};
const names = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || v.length > 200) throw new InvalidPayload(`${what}: at most 200 names`);
  return v.map((x) => required(x, what, 256));
};
/** The end of a node's log a view asks for (the server keeps no more than 2000 lines to hand). */
const nodeLogsSpec = (r: Record<string, unknown>): Extract<ViewSpec, { kind: "node.logs" }> => {
  const lines = optId(r.lines, "lines");
  if (lines !== undefined && lines > 2000) throw new InvalidPayload("lines: an integer from 1 to 2000");
  return { kind: "node.logs", node: validate.nodeStt(r.node)[0], ...(lines !== undefined ? { lines } : {}) };
};
const BOT_TEXTS = ["identity", "conduct", "nudge_after", "owner_ref", "agent", "backup", "home_context", "node"] as const;
const BOT_LISTS = ["repos", "add_labels", "remove_labels", "allow_nodes", "disallow_nodes"] as const;
/** The bot settings a client may change: the fields it names, no other. */
const botEdit = (v: unknown): BotEdit => {
  const r = record(v, "edit");
  const out: Record<string, unknown> = optBool(r, ["stop", "old_node_stopped"]);
  for (const k of BOT_TEXTS) if (r[k] !== undefined) out[k] = text(r[k], k, TEXT_CAP);
  for (const k of BOT_LISTS) if (r[k] !== undefined) out[k] = names(r[k], k);
  const runs = optId(r.max_concurrent_runs, "max_concurrent_runs");
  if (runs !== undefined) out.max_concurrent_runs = runs;
  if (!Object.keys(out).some((k) => k !== "stop" && k !== "old_node_stopped" && k !== "owner_ref")) throw new InvalidPayload("edit: nothing to change");
  return out as BotEdit;
};
/** What an edit was made from. */
const botExpect = (v: unknown): BotExpect => {
  const r = record(v, "expect");
  return {
    ...(r.identity !== undefined ? { identity: text(r.identity, "identity", TEXT_CAP) } : {}),
    ...(r.conduct !== undefined ? { conduct: text(r.conduct, "conduct", TEXT_CAP) } : {}),
    ...(r.repos !== undefined ? { repos: names(r.repos, "repos") } : {}),
  };
};
/** A Telegram bot's token, never quoted in a refusal. */
const telegramToken = (v: unknown) => required(v, "token", 256);
const newRule = (v: unknown): NewRule => {
  const r = record(v, "rule");
  if (!Array.isArray(r.use) || !r.use.length || r.use.length > 50) throw new InvalidPayload("use: 1 to 50 entries");
  if (r.priority !== undefined && !Number.isSafeInteger(r.priority)) throw new InvalidPayload("priority: an integer");
  return {
    match: optText(record(r.match, "match"), ["workload", "repo", "goal", "label", "bot", "owner", "channel"], 256),
    use: r.use.map((x) => {
      const u = record(x, "use");
      return { harness: required(u.harness, "harness", 64), ...optText(u, ["node", "model", "effort"], 128) };
    }),
    ...(r.priority !== undefined ? { priority: r.priority as number } : {}),
  };
};
const FORM_ID = /^[0-9a-f]{32}$/;
/** A sealed reply: the server's whole-reply cap (`MAX_SEALED`, `sealed.rs`), files included. */
export const SEALED_CAP = 256 * 1024;

const key = (v: unknown) => {
  const k = text(v, "idempotencyKey", KEY_CAP);
  if (!k) throw new InvalidPayload("idempotencyKey: 1 to 128 characters");
  return k;
};

const optChatKind = (v: unknown): ChatSearchKind | undefined => {
  if (v === undefined) return undefined;
  if (v !== "direct" && v !== "thread") throw new InvalidPayload("chatKind: expected direct or thread");
  return v;
};

export type { DocCommentWrite, DocCommentResult };

/** Validators per invoke channel: each returns the checked arguments. */
export const validate = {
  docComment(value: unknown): DocCommentWrite {
    const r = record(value, "comment");
    const required = (key: string, limit = TEXT_CAP) => {
      const s = text(r[key], key, limit);
      if (!s.trim()) throw new InvalidPayload(key + ": required");
      return s;
    };
    const op = r.op;
    switch (op) {
      case "add": {
        const add = { op: "add" as const, path: required("path", 512), version: required("version", 128), body: required("body") };
        if (r.anchor === undefined) return add;
        const a = record(r.anchor, "anchor");
        const quote = text(a.quote, "quote", 2000);
        if (!quote.trim()) throw new InvalidPayload("quote: required");
        const h = a.section === undefined ? null : record(a.section, "section");
        return { ...add, anchor: {
          quote, prefix: text(a.prefix, "prefix", 48), suffix: text(a.suffix, "suffix", 48),
          section: h ? { id: text(h.id, "heading id", 4096), text: text(h.text, "heading", 4096) } : undefined,
        } };
      }
      case "reply": return { op, id: id(r.id, "id"), body: required("body") };
      case "resolve":
      case "reopen": return { op, id: id(r.id, "id") };
      case "delete": return { op, id: id(r.id, "id"), reply: optId(r.reply, "reply") };
      case "ask": {
        const bot = required("bot", 40);
        if (botNameProblem(bot)) throw new InvalidPayload("bot: a bot name");
        return { op, bot, note: required("note") };
      }
      default: throw new InvalidPayload("unknown comment operation");
    }
  },
  pageChats(q: unknown) {
    const r = q === undefined ? {} : record(q, "query");
    const limit = optId(r.limit, "limit");
    if (limit !== undefined && limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
    const out: ChatQuery = { limit };
    if (r.q !== undefined) out.q = text(r.q, "q", 200);
    if (r.kind !== undefined) {
      if (r.kind !== "direct" && r.kind !== "thread") throw new InvalidPayload("kind: expected direct or thread");
      out.kind = r.kind;
    }
    if (r.parent_chat_id !== undefined) out.parent_chat_id = id(r.parent_chat_id, "parent_chat_id");
    if (r.archived !== undefined) {
      if (typeof r.archived !== "boolean") throw new InvalidPayload("archived: boolean");
      out.archived = r.archived;
    }
    if (r.cursor !== undefined) out.cursor = text(r.cursor, "cursor", 128);
    return [out] as const;
  },
  listMessages(chatId: unknown, q: unknown) {
    const r = q === undefined ? {} : record(q, "query");
    const limit = r.limit === undefined ? undefined : id(r.limit, "limit");
    if (limit !== undefined && limit > 500) throw new InvalidPayload("limit: at most 500");
    return [id(chatId, "chatId"), { after: optId(r.after, "after"), before: optId(r.before, "before"), limit }] as const;
  },
  sendMessage(m: unknown) {
    const r = record(m, "message");
    const atts = r.attachments === undefined ? [] : r.attachments;
    if (!Array.isArray(atts) || atts.length > 10) throw new InvalidPayload("attachments: at most 10");
    const body = text(r.text, "text", TEXT_CAP);
    const attachments = atts.map(attachment);
    if (!body.trim() && attachments.length === 0) throw new InvalidPayload("text must not be empty");
    const replyTo = optId(r.replyTo, "replyTo");
    let refs: string[] | undefined;
    if (r.refs !== undefined) {
      if (!Array.isArray(r.refs) || r.refs.length > 32) throw new InvalidPayload("refs: at most 32");
      refs = r.refs.map((x) => text(x, "ref", 512));
    }
    return [{ chatId: id(r.chatId, "chatId"), text: body, ...(refs ? { refs } : {}), attachments, idempotencyKey: key(r.idempotencyKey), ...(replyTo ? { replyTo } : {}) }] as const;
  },
  editMessage(chatId: unknown, msgId: unknown, body: unknown) {
    const b = record(body, "edit");
    const keys = Object.keys(b);
    let out: MessageEditBody;
    if (keys.length === 1 && keys[0] === "text") {
      const t = text(b.text, "text", TEXT_CAP);
      if (!t.trim()) throw new InvalidPayload("text must not be empty");
      out = { text: t };
    } else if (keys.length === 1 && keys[0] === "react") out = { react: text(b.react, "react", 16) };
    else if (keys.length === 1 && keys[0] === "delete" && b.delete === true) out = { delete: true };
    else throw new InvalidPayload("edit: one of {text}, {react}, {delete: true}");
    return [id(chatId, "chatId"), id(msgId, "msgId"), out] as const;
  },
  updateChat(chatId: unknown, body: unknown): readonly [number, ChatEditBody] {
    const b = record(body, "body");
    for (const k of Object.keys(b)) {
      if (k !== "title" && k !== "bot_wake" && k !== "archived") {
        throw new InvalidPayload(`body: unknown field ${k}`);
      }
    }
    const out: ChatEditBody = {};
    if (b.title !== undefined) {
      if (typeof b.title !== "string" || b.title.length > 1024) {
        throw new InvalidPayload("body.title: one line, at most 200 characters");
      }
      const trimmed = b.title.trim();
      if (trimmed.length > 200 || /[\r\n]/.test(trimmed)) {
        throw new InvalidPayload("body.title: one line, at most 200 characters");
      }
      out.title = trimmed;
    }
    if (b.bot_wake !== undefined) {
      if (b.bot_wake !== "all" && b.bot_wake !== "mention") {
        throw new InvalidPayload("body.bot_wake: all or mention");
      }
      out.bot_wake = b.bot_wake;
    }
    if (b.archived !== undefined) {
      if (typeof b.archived !== "boolean") throw new InvalidPayload("body.archived: boolean");
      out.archived = b.archived;
    }
    if (Object.keys(out).length === 0) {
      throw new InvalidPayload("body: at least one of title, bot_wake, or archived");
    }
    return [id(chatId, "chatId"), out] as const;
  },
  chatMsg(chatId: unknown, msgId: unknown) {
    return [id(chatId, "chatId"), id(msgId, "msgId")] as const;
  },
  pressButton(chatId: unknown, msgId: unknown, data: unknown, k: unknown) {
    const d = text(data, "data", 64);
    if (!d) throw new InvalidPayload("data: 1 to 64 bytes");
    return [id(chatId, "chatId"), id(msgId, "msgId"), d, key(k)] as const;
  },
  markRead(chatId: unknown, seq: unknown) {
    return [id(chatId, "chatId"), id(seq, "seq")] as const;
  },
  placement(of: unknown): [PlacementOf] {
    const r = record(of, "placement");
    const keys = Object.keys(r);
    if (keys.length === 1 && keys[0] === "task") return [{ task: id(r.task, "task") }];
    if (!("bot" in r) || keys.some((k) => k !== "bot" && k !== "channel")) throw new InvalidPayload("placement: one of bot or task");
    const b = text(r.bot, "bot", 40);
    if (botNameProblem(b)) throw new InvalidPayload("bot: a bot name");
    if (r.channel === undefined) return [{ bot: b }];
    const channel = CHANNELS.find(([c]) => c === r.channel)?.[0];
    if (!channel) throw new InvalidPayload("placement: a channel");
    return [{ bot: b, channel }];
  },
  pairChat(bot: unknown) {
    const b = text(bot, "bot", 80);
    if (!/^(bot:)?[a-z0-9][a-z0-9_-]*$/i.test(b)) throw new InvalidPayload("bot: a bot name");
    return [b] as const;
  },
  createBot(bot: unknown) {
    const r = record(bot, "bot");
    const n = text(r.name, "name", 40);
    if (botNameProblem(n)) throw new InvalidPayload("name: a bot name");
    const identity = r.identity === undefined ? "" : text(r.identity, "identity", ROLE_CAP);
    return [{ name: n, agent: name(r.agent, "agent"), identity, ...onNode(r.node) }] as const;
  },
  renameBot(bot: unknown, to: unknown) {
    const names = [text(bot, "bot", 40), text(to, "to", 40)] as const;
    for (const n of names) if (botNameProblem(n)) throw new InvalidPayload("renameBot: a bot name");
    return names;
  },
  harness(h: unknown) {
    return [name(h, "harness")] as const;
  },
  runtime(n: unknown) {
    return [name(n, "runtime")] as const;
  },
  loginRuntime(n: unknown, how: unknown) {
    const r = record(how, "login");
    const method = text(r.method, "method", 32);
    if (!/^[a-z][a-z0-9_]*$/.test(method)) throw new InvalidPayload("method: a login method");
    const out: { method: string; provider?: string } = { method };
    if (r.provider !== undefined) out.provider = name(r.provider, "provider");
    return [name(n, "runtime"), out] as const;
  },
  submitForm(form: unknown, sealed: unknown) {
    const f = text(form, "form", 32);
    if (!FORM_ID.test(f)) throw new InvalidPayload("form: 32 hex digits");
    const s = text(sealed, "sealed", SEALED_CAP);
    if (!s.startsWith(`sealed.v1.${f}.`) || !/^[A-Za-z0-9_-]+$/.test(s.slice(`sealed.v1.${f}.`.length)))
      throw new InvalidPayload("sealed: a sealed reply to this form");
    return [f, s] as const;
  },
  form(form: unknown) {
    const f = text(form, "form", 32);
    if (!FORM_ID.test(f)) throw new InvalidPayload("form: 32 hex digits");
    return [f] as const;
  },
  uploadBlob(f: unknown, maxBytes: number) {
    const r = record(f, "file");
    if (!(r.bytes instanceof Uint8Array)) throw new InvalidPayload("bytes: a Uint8Array");
    const over = tooLarge(typeof r.name === "string" ? r.name : "The file", r.bytes.byteLength, maxBytes);
    if (over) throw new InvalidPayload(over);
    const mime = typeof r.mime === "string" && MIME.test(r.mime) ? r.mime : "application/octet-stream";
    const name = text(r.name, "name", 255).replace(/[/\\\u0000-\u001f]/g, "_") || "file";
    return [{ name, mime, bytes: r.bytes }] as const;
  },
  transcribe(a: unknown) {
    const r = record(a, "audio");
    if (!(r.bytes instanceof Uint8Array) || r.bytes.byteLength === 0) throw new InvalidPayload("bytes: a non-empty Uint8Array");
    if (r.bytes.byteLength > MAX_VOICE_BYTES) throw new InvalidPayload(`audio is over the ${MAX_VOICE_BYTES} byte limit`);
    if (typeof r.mime !== "string" || !(r.mime === PCM_MIME || /^audio\/(webm|ogg)(;\s*codecs=opus)?$/i.test(r.mime))) throw new InvalidPayload("mime: audio/webm or audio/ogg (Opus), or 16 kHz PCM");
    const language = VOICE_LANGUAGES.find((l) => l.id === r.language)?.id;
    if (!language) throw new InvalidPayload("language: one of the voice languages");
    const model = r.model === undefined ? {} : { model: validate.sttModel(r.model)[0] };
    return [{ bytes: r.bytes, mime: r.mime, language: language as VoiceLanguage, ...model }] as const;
  },
  liveId(id: unknown) {
    if (typeof id !== "string" || !LIVE_ID.test(id)) throw new InvalidPayload("id: a live recording's id");
    return [id] as const;
  },
  liveAudio(id: unknown, pcm: unknown) {
    if (!(pcm instanceof Uint8Array) || pcm.byteLength === 0 || pcm.byteLength % 2 || pcm.byteLength > MAX_LIVE_CHUNK) throw new InvalidPayload("pcm: some 16-bit audio");
    return [validate.liveId(id)[0], pcm] as const;
  },
  sttModel(m: unknown) {
    if (typeof m !== "string" || !MODEL_ID.test(m)) throw new InvalidPayload("model: a speech model id");
    return [m] as const;
  },
  nodeStt(n: unknown) {
    if (typeof n !== "string" || !NODE_NAME.test(n)) throw new InvalidPayload("node: a node name");
    return [n] as const;
  },
  nodeSttModel(n: unknown, m: unknown) {
    return [...validate.nodeStt(n), ...validate.sttModel(m)] as const;
  },
  setNodeStt(n: unknown, m: unknown) {
    return [...validate.nodeStt(n), m === null ? null : validate.sttModel(m)[0]] as const;
  },
  ruleTarget(t: unknown): RuleTarget {
    const r = record(t, "target");
    const keys = Object.keys(r).filter((k) => k !== "wake");
    if (keys.length !== 1) throw new InvalidPayload("target: one of all, chat, bot, service, routine");
    const [k] = keys;
    if (k === "all" && r.all === true) return { all: true };
    if (k === "chat" && typeof r.chat === "string" && /^(\*|[1-9][0-9]{0,15})$/.test(r.chat)) return { chat: r.chat };
    if (k === "bot" && typeof r.bot === "string" && !botNameProblem(r.bot)) return { bot: r.bot };
    if (k === "service" && r.service === "*") return { service: "*" };
    if (k === "routine" && r.routine === "*") return { routine: "*" };
    throw new InvalidPayload("target: one of all, chat (an id or *), bot (a name), service *, routine *");
  },
  rule(b: unknown) {
    const target = validate.ruleTarget(b);
    const wake = (record(b, "rule") as { wake?: unknown }).wake;
    if (!Array.isArray(wake) || wake.length > RULE_EVENTS.length || !wake.every((w) => typeof w === "string" && RULE_EVENTS.includes(w)))
      throw new InvalidPayload(`wake: at most ${RULE_EVENTS.length} of ${RULE_EVENTS.join(", ")}`);
    return [{ ...target, wake: wake as string[] }] as const;
  },
  removeRule(t: unknown) {
    return [validate.ruleTarget(t)] as const;
  },
  sink(c: unknown) {
    const r = record(c, "sink");
    for (const k of Object.keys(r)) if (!["sink", "enabled", "config"].includes(k)) throw new InvalidPayload(`sink: unknown field ${k}`);
    if (r.sink !== "desktop" && r.sink !== "telegram") throw new InvalidPayload("sink: desktop or telegram");
    const out: SinkChange = { sink: r.sink };
    if (r.enabled !== undefined) {
      if (typeof r.enabled !== "boolean") throw new InvalidPayload("enabled: a boolean");
      out.enabled = r.enabled;
    }
    if (r.config !== undefined) {
      const c2 = record(r.config, "config");
      const cfg: SinkChange["config"] = {};
      const keys = r.sink === "desktop" ? ["server_notices"] : ["bot", "delay_seconds"];
      for (const k of Object.keys(c2)) if (!keys.includes(k)) throw new InvalidPayload(`config: unknown field ${k}`);
      if (c2.server_notices !== undefined) {
        const v = c2.server_notices;
        if (v !== "desktop" && v !== "telegram" && v !== "both") throw new InvalidPayload("config.server_notices: desktop, telegram or both");
        cfg.server_notices = v;
      }
      if (c2.bot !== undefined) {
        if (typeof c2.bot !== "string" || botNameProblem(c2.bot)) throw new InvalidPayload("config.bot: a bot name");
        cfg.bot = c2.bot;
      }
      if (c2.delay_seconds !== undefined) {
        const d = c2.delay_seconds;
        if (typeof d !== "number" || !Number.isSafeInteger(d) || d < 0 || d > 86400) throw new InvalidPayload("config.delay_seconds: 0 to 86400");
        cfg.delay_seconds = d;
      }
      out.config = cfg;
    }
    return [out] as const;
  },
  rcReply(rid: unknown, reply: unknown) {
    const r = record(reply, "reply");
    const { undoWorkspace, ...said } = r;
    if (JSON.stringify(said).length > 256 * 1024) throw new InvalidPayload("reply: at most 256 KiB");
    if (r.ok === true) {
      const undo = undoWorkspace === undefined ? null : validate.workspaceState(undoWorkspace)[0];
      const touched = r.touchedPaneIds;
      if (touched !== undefined && (!Array.isArray(touched) || touched.length > 256)) throw new InvalidPayload("touchedPaneIds: at most 256 pane ids");
      return [id(rid, "id"), { ok: true as const, value: r.value, ...(undo ? { undoWorkspace: undo } : {}), ...(touched ? { touchedPaneIds: touched.map((p) => text(p, "paneId", 128)) } : {}) }] as const;
    }
    const e = record(r.error, "error");
    const status = typeof e.status === "number" && e.status >= 400 && e.status < 500 ? e.status : 400;
    const error: RcError = { status, code: text(e.code, "code", 40), message: text(e.message, "message", 500) };
    if (e.hint !== undefined) error.hint = text(e.hint, "hint", 500);
    return [id(rid, "id"), { ok: false as const, error }] as const;
  },
  rcState(patch: unknown) {
    const p = record(patch, "patch");
    const keys = Object.keys(p);
    if (!keys.length || keys.length > 64) throw new InvalidPayload("patch: 1 to 64 paths");
    if (JSON.stringify(p).length > 64 * 1024) throw new InvalidPayload("patch: at most 64 KiB");
    for (const k of keys) text(k, "path", 128);
    return [p] as const;
  },
  rcConsent(promptId: unknown, decision: unknown) {
    const pid = text(promptId, "id", 64);
    if (!/^rcp-[0-9]+$/.test(pid)) throw new InvalidPayload("id: a consent prompt id");
    if (decision !== "allow_once" && decision !== "allow_run" && decision !== "always_allow" && decision !== "deny") {
      throw new InvalidPayload("decision: allow_once, allow_run, always_allow or deny");
    }
    return [pid, decision as RcConsentDecision] as const;
  },
  rcAnswer(id: unknown, answer: unknown) {
    const qid = text(id, "id", 64);
    if (answer === null) return [qid, null] as const;
    const r = record(answer, "answer");
    const out: { button?: string; text?: string } = {};
    if (r.button !== undefined) out.button = text(r.button, "button", 64);
    if (r.text !== undefined) out.text = text(r.text, "text", 8000);
    return [qid, out as RcAnswer] as const;
  },
  rcTour(bot: unknown) {
    if (bot === null) return [null] as const;
    const name = text(bot, "bot", 40);
    if (botNameProblem(name)) throw new InvalidPayload("bot: a bot's name");
    return [name] as const;
  },
  rcUndo(changeId: unknown) {
    return [optId(changeId, "changeId")] as const;
  },
  viewing(ids: unknown) {
    if (!Array.isArray(ids) || ids.length > 2) throw new InvalidPayload("chatIds: at most 2 chat ids");
    return [ids.map((v) => id(v, "chatId"))] as const;
  },
  chatId(chatId: unknown) {
    return [id(chatId, "chatId")] as const;
  },
  setDraft(chatId: unknown, t: unknown) {
    return [id(chatId, "chatId"), text(t, "draft", DRAFT_WIRE_CAP)] as const;
  },
  refs(refs: unknown) {
    if (!Array.isArray(refs) || refs.length === 0 || refs.length > RESOLVE_CAP) throw new InvalidPayload(`refs: 1 to ${RESOLVE_CAP} refs`);
    return [refs.map((r) => text(r, "ref", 300))] as const;
  },
  ref(ref: unknown) {
    return [ref === undefined ? undefined : text(ref, "ref", 300)] as const;
  },
  url(u: unknown) {
    return [webUrl(u)] as const;
  },
  /** Any length up to a copy's: a link too long to open can still be copied. */
  menuLink(v: unknown): readonly [MenuLink] {
    const r = record(v, "link");
    const at: Pick<MenuLink, "at"> = {};
    if (r.at !== undefined) {
      if (!Array.isArray(r.at) || r.at.length !== 2 || !r.at.every((n) => Number.isFinite(n) && Math.abs(n as number) < 1e5)) throw new InvalidPayload("at: a point");
      at.at = [Math.round(r.at[0] as number), Math.round(r.at[1] as number)];
    }
    if (r.does !== undefined) {
      if (!Array.isArray(r.does) || r.does.length > ITEM_ACTIONS.length || !r.does.every((d) => ITEM_ACTIONS.includes(d as ItemAction))) throw new InvalidPayload("does: a list of item actions");
      return [{ does: r.does as ItemAction[], ...at }] as const;
    }
    const link: MenuLink = r.ref !== undefined ? { ref: text(r.ref, "ref", 300) } : r.url !== undefined || r.clicked !== true ? { url: text(r.url, "url", MAX_COPY) } : {};
    if (r.selected !== undefined) link.selected = text(r.selected, "selected", MAX_COPY);
    if (r.clicked === true) link.clicked = true;
    if (r.shown !== undefined) {
      if (r.shown !== "preview" && r.shown !== "pane") throw new InvalidPayload("shown: preview or pane");
      link.shown = r.shown;
    }
    if (r.item !== undefined) {
      const { kind, source, name } = record(r.item, "item");
      if (kind !== "image" && kind !== "file") throw new InvalidPayload("item: an image or a file");
      const from = text(source, "source", 4096);
      if (!/^(blob:[0-9a-f]{64}$|\/d\/.)/.test(from)) throw new InvalidPayload("source: a blob or a doc");
      link.item = { kind, source: from, ...(name === undefined ? {} : { name: text(name, "name", 1000) }) };
    }
    return [{ ...link, ...at }] as const;
  },
  sha256(v: unknown): [string] {
    if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) throw new InvalidPayload("sha256: 64 hex digits");
    return [v];
  },
  copyText(t: unknown) {
    return [text(t, "text", MAX_COPY)] as const;
  },
  connectPairing(o: unknown) {
    const r = record(o, "connectPairing");
    for (const k of Object.keys(r)) if (k !== "node") throw new InvalidPayload(`connectPairing: unknown field ${k}`);
    if (typeof r.node !== "boolean") throw new InvalidPayload("node: true or false");
    return [r.node] as const;
  },
  hubSubscribe(view: unknown): readonly [ViewSpec] {
    const r = record(view, "view");
    switch (r.kind) {
      case "chats.summary":
        return [{ kind: "chats.summary" }] as const;
      case "chats.search": {
        const q = text(r.q, "q", 200);
        const limit = id(r.limit, "limit");
        if (limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
        const chatKind = optChatKind(r.chatKind);
        return [{ kind: "chats.search", q, ...(chatKind ? { chatKind } : {}), limit }] as const;
      }
      case "chat.threads": {
        const parentChatId = id(r.parentChatId, "parentChatId");
        const q = r.q === undefined ? undefined : text(r.q, "q", 200);
        let archived: boolean | undefined;
        if (r.archived !== undefined) {
          if (typeof r.archived !== "boolean") throw new InvalidPayload("archived: boolean");
          archived = r.archived;
        }
        const limit = id(r.limit, "limit");
        if (limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
        return [
          {
            kind: "chat.threads",
            parentChatId,
            ...(q !== undefined ? { q } : {}),
            ...(archived !== undefined ? { archived } : {}),
            limit,
          },
        ] as const;
      }
      case "search.resources": {
        const q = text(r.q, "q", 200);
        let kinds: ("bot" | "task" | "doc" | "blob")[] | undefined;
        if (r.kinds !== undefined) {
          if (!Array.isArray(r.kinds) || r.kinds.length > 4) throw new InvalidPayload("kinds: array of up to 4 kinds");
          kinds = r.kinds.map((k) => {
            if (k !== "bot" && k !== "task" && k !== "doc" && k !== "blob") {
              throw new InvalidPayload("kinds: expected bot, task, doc, or blob");
            }
            return k;
          });
        }
        const scope = r.scope === undefined ? undefined : text(r.scope, "scope", 64);
        const limit = optId(r.limit, "limit");
        if (limit !== undefined && limit > 25) throw new InvalidPayload("limit: at most 25");
        return [{ kind: "search.resources", q, ...(kinds ? { kinds } : {}), ...(scope ? { scope } : {}), ...(limit !== undefined ? { limit } : {}) }] as const;
      }
      case "chat.messages": {
        const chatId = id(r.chatId, "chatId");
        const limit = id(r.limit, "limit");
        if (limit > 500) throw new InvalidPayload("limit: at most 500");
        return [{ kind: "chat.messages", chatId, limit }] as const;
      }
      case "refs.batch": {
        if (!Array.isArray(r.refs) || r.refs.length > RESOLVE_CAP) throw new InvalidPayload(`refs: at most ${RESOLVE_CAP} refs`);
        return [{ kind: "refs.batch", refs: r.refs.map((x) => text(x, "ref", 300)) }] as const;
      }
      case "bots.list":
        return [{ kind: "bots.list" }] as const;
      case "nodes.list":
        return [{ kind: "nodes.list" }] as const;
      case "bot.detail":
        return [{ kind: "bot.detail", bot: botName(r.bot, "bot") }] as const;
      case "node.detail":
        return [{ kind: "node.detail", node: validate.nodeStt(r.node)[0] }] as const;
      case "node.logs":
        return [nodeLogsSpec(r)] as const;
      case "rules.list":
        return [{ kind: "rules.list" }] as const;
      case "runtimes.list":
        return [{ kind: "runtimes.list", ...optText(r, ["node"], 128) }] as const;
      case "form.detail": {
        const [formId] = validate.form(r.formId);
        return [{ kind: "form.detail", formId }] as const;
      }
      case "node.stt": {
        const [node] = validate.nodeStt(r.node);
        return [{ kind: "node.stt", node }] as const;
      }
      case "doc.detail": {
        const path = text(r.path, "path", 512);
        if (!path) throw new InvalidPayload("path: required");
        const version = r.version === undefined ? undefined : text(r.version, "version", 128);
        return [{ kind: "doc.detail", path, ...(version ? { version } : {}) }] as const;
      }
      case "doc.log": {
        const path = text(r.path, "path", 512);
        if (!path) throw new InvalidPayload("path: required");
        return [{ kind: "doc.log", path }] as const;
      }
      case "doc.comments": {
        const path = text(r.path, "path", 512);
        if (!path) throw new InvalidPayload("path: required");
        const version = r.version === undefined ? undefined : text(r.version, "version", 128);
        return [{ kind: "doc.comments", path, ...(version ? { version } : {}) }] as const;
      }
      case "docs.list": {
        const prefix = text(r.prefix, "prefix", 512);
        if (!prefix) throw new InvalidPayload("prefix: required");
        return [{ kind: "docs.list", prefix }] as const;
      }
      case "blob.meta": {
        const sha256 = text(r.sha256, "sha256", 64).toLowerCase();
        if (!SHA.test(sha256)) throw new InvalidPayload("sha256: 64 hex digits");
        return [{ kind: "blob.meta", sha256 }] as const;
      }
      case "task.detail":
        return [{ kind: "task.detail", taskId: id(r.taskId, "taskId") }] as const;
      case "task.events":
        return [{ kind: "task.events", taskId: id(r.taskId, "taskId") }] as const;
      case "task.runs":
        return [{ kind: "task.runs", taskId: id(r.taskId, "taskId") }] as const;
      case "run.log":
        return [{ kind: "run.log", ...runKey(r) }] as const;
      case "run.meta":
        return [{ kind: "run.meta", ...runKey(r) }] as const;
      case "tasks.list":
        return [tasksListSpec(r)] as const;
      case "runs.list":
        return [runsListSpec(r)] as const;
      case "asks.list":
        return [asksListSpec(r)] as const;
      case "services.list":
      case "service.logs":
      case "node.metrics":
      case "goals.list":
      case "routines.list":
      case "routine.tasks":
        return [opsViewSpec(r)!] as const;
      case "tunnels.list":
        return [{ kind: "tunnels.list" }] as const;
      case "pins.list":
        return [{ kind: "pins.list" }] as const;
      case "inbox.list":
        return [{ kind: "inbox.list", ...(r.archived === true ? { archived: true } : {}) }] as const;
      case "tunnels.detail": {
        const tunnelId = text(r.tunnelId, "tunnelId", 128);
        if (!tunnelId) throw new InvalidPayload("tunnelId: required");
        return [{ kind: "tunnels.detail", tunnelId }] as const;
      }
      case "stats.cost": {
        const since = r.since === undefined ? undefined : text(r.since, "since", 64);
        const until = r.until === undefined ? undefined : text(r.until, "until", 64);
        const breakdown = r.breakdown === undefined ? undefined : text(r.breakdown, "breakdown", 32);
        const stepDays = r.stepDays === undefined ? undefined : id(r.stepDays, "stepDays");
        return [
          {
            kind: "stats.cost",
            ...(since ? { since } : {}),
            ...(until ? { until } : {}),
            ...(breakdown ? { breakdown } : {}),
            ...(stepDays !== undefined ? { stepDays } : {}),
          },
        ] as const;
      }
      case "stats.history": {
        const since = r.since === undefined ? undefined : text(r.since, "since", 64);
        const until = r.until === undefined ? undefined : text(r.until, "until", 64);
        return [{ kind: "stats.history", ...(since ? { since } : {}), ...(until ? { until } : {}) }] as const;
      }
      case "stats.attention": {
        const since = r.since === undefined ? undefined : text(r.since, "since", 64);
        const until = r.until === undefined ? undefined : text(r.until, "until", 64);
        const bot = r.bot === undefined ? undefined : text(r.bot, "bot", 64);
        const stepDays = r.stepDays === undefined ? undefined : id(r.stepDays, "stepDays");
        const tz = r.tz === undefined ? undefined : text(r.tz, "tz", 64);
        const heatmapDays = r.heatmapDays === undefined ? undefined : id(r.heatmapDays, "heatmapDays");
        return [
          {
            kind: "stats.attention",
            ...(since ? { since } : {}),
            ...(until ? { until } : {}),
            ...(bot ? { bot } : {}),
            ...(stepDays !== undefined ? { stepDays } : {}),
            ...(tz ? { tz } : {}),
            ...(heatmapDays !== undefined ? { heatmapDays } : {}),
          },
        ] as const;
      }
      case "stats.flow": {
        const since = r.since === undefined ? undefined : text(r.since, "since", 64);
        const until = r.until === undefined ? undefined : text(r.until, "until", 64);
        return [{ kind: "stats.flow", ...(since ? { since } : {}), ...(until ? { until } : {}) }] as const;
      }
      default:
        throw new InvalidPayload("view.kind: unknown view");
    }
  },
  hubSubId(subId: unknown): readonly [string] {
    const s = text(subId, "subId", 64);
    if (!/^[a-z0-9_-]+$/i.test(s)) throw new InvalidPayload("subId: invalid id");
    return [s] as const;
  },
  hubSetPaused(subId: unknown, paused: unknown): readonly [string, boolean] {
    const [idVal] = validate.hubSubId(subId);
    if (typeof paused !== "boolean") throw new InvalidPayload("paused: boolean");
    return [idVal, paused] as const;
  },
  workspaceState(state: unknown): readonly [unknown | null] {
    if (state === null || state === undefined) return [null] as const;
    const r = record(state, "workspace");
    if (JSON.stringify(r).length > 512 * 1024) throw new InvalidPayload("workspace: at most 512 KiB");
    return [r] as const;
  },
  uiState(state: unknown): readonly [unknown | null] {
    if (state === null || state === undefined) return [null] as const;
    const r = record(state, "uiState");
    if (JSON.stringify(r).length > 16 * 1024) throw new InvalidPayload("uiState: at most 16 KiB");
    return [r] as const;
  },
  layouts(state: unknown): readonly [Record<string, unknown>] {
    const r = record(state, "layouts");
    if (JSON.stringify(r).length > 512 * 1024) throw new InvalidPayload("Saved layouts can take 512 KiB in all: delete one first");
    return [r] as const;
  },
  browserPaneId(paneId: unknown): readonly [string] {
    const p = text(paneId, "paneId", 64);
    if (!/^[a-z0-9_-]+$/i.test(p)) throw new InvalidPayload("paneId: invalid id");
    return [p] as const;
  },
  browserBounds(bounds: unknown): BrowserBounds {
    const r = record(bounds, "bounds");
    const dim = (v: unknown, field: string) => {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 16384) {
        throw new InvalidPayload(`bounds.${field}: finite number between 0 and 16384`);
      }
      return Math.round(v);
    };
    return { x: dim(r.x, "x"), y: dim(r.y, "y"), width: dim(r.width, "width"), height: dim(r.height, "height") };
  },
  browserMount(paneId: unknown, opts: unknown): readonly [string, BrowserMountOptions] {
    const [pid] = validate.browserPaneId(paneId);
    const r = opts === undefined ? {} : record(opts, "opts");
    const out: BrowserMountOptions = {};
    if (r.url !== undefined) out.url = webUrl(r.url);
    if (r.tunnelId !== undefined) {
      const tid = text(r.tunnelId, "tunnelId", 128);
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(tid)) throw new InvalidPayload("tunnelId: invalid id");
      out.tunnelId = tid;
    }
    if (r.zoomFactor !== undefined) {
      if (typeof r.zoomFactor !== "number" || !Number.isFinite(r.zoomFactor) || r.zoomFactor < 0.5 || r.zoomFactor > 2.0) {
        throw new InvalidPayload("zoomFactor: number between 0.5 and 2.0");
      }
      out.zoomFactor = r.zoomFactor;
    }
    if (r.bounds !== undefined) out.bounds = validate.browserBounds(r.bounds);
    if (r.visible !== undefined) {
      if (typeof r.visible !== "boolean") throw new InvalidPayload("visible: boolean");
      out.visible = r.visible;
    }
    if (r.overlay !== undefined) {
      if (typeof r.overlay !== "boolean") throw new InvalidPayload("overlay: boolean");
      out.overlay = r.overlay;
    }
    return [pid, out] as const;
  },
  browserNavigate(paneId: unknown, target: unknown): readonly [string, BrowserNavigateTarget] {
    const [pid] = validate.browserPaneId(paneId);
    const r = record(target, "target");
    const out: BrowserNavigateTarget = {};
    if (r.url !== undefined) out.url = webUrl(r.url);
    if (r.tunnelId !== undefined) {
      const tid = text(r.tunnelId, "tunnelId", 128);
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(tid)) throw new InvalidPayload("tunnelId: invalid id");
      out.tunnelId = tid;
    }
    if (!out.url && !out.tunnelId) throw new InvalidPayload("target: url or tunnelId required");
    return [pid, out] as const;
  },
  findInView(paneId: unknown, req: unknown, focus: unknown): readonly [string, FindInView | null, boolean] {
    const [pid] = validate.browserPaneId(paneId);
    if (focus !== undefined && typeof focus !== "boolean") throw new InvalidPayload("focus: boolean");
    if (req === null) return [pid, null, focus === true] as const;
    const { text: words, step } = (req ?? {}) as Partial<FindInView>;
    if (typeof words !== "string" || words.length > MAX_FIND) throw new InvalidPayload(`text: at most ${MAX_FIND} characters`);
    if (step !== 0 && step !== 1 && step !== -1) throw new InvalidPayload("step: 0, 1 or -1");
    return [pid, { text: words, step }, false] as const;
  },
  browserAction(paneId: unknown, action: unknown): readonly [string, BrowserNavAction] {
    const [pid] = validate.browserPaneId(paneId);
    if (action !== "back" && action !== "forward" && action !== "reload" && action !== "stop" && action !== "authenticate" && action !== "focus") {
      throw new InvalidPayload("action: back, forward, reload, stop, authenticate, or focus");
    }
    return [pid, action] as const;
  },
  browserSetBounds(paneId: unknown, bounds: unknown, visible: unknown): readonly [string, BrowserBounds, boolean] {
    const [pid] = validate.browserPaneId(paneId);
    if (typeof visible !== "boolean") throw new InvalidPayload("visible: boolean");
    return [pid, validate.browserBounds(bounds), visible] as const;
  },
  browserSetZoom(paneId: unknown, zoomFactor: unknown): readonly [string, number] {
    const [pid] = validate.browserPaneId(paneId);
    if (typeof zoomFactor !== "number" || !Number.isFinite(zoomFactor) || zoomFactor < 0.5 || zoomFactor > 2.0) {
      throw new InvalidPayload("zoomFactor: number between 0.5 and 2.0");
    }
    return [pid, zoomFactor] as const;
  },
  cardsPlace(frame: unknown, bounds: unknown): readonly [CardsFrame, BrowserBounds | null] {
    if (!CARDS_FRAMES.includes(frame as CardsFrame)) throw new InvalidPayload("frame: unknown");
    return [frame as CardsFrame, bounds === null ? null : validate.browserBounds(bounds)] as const;
  },
  browserOccluded(occluded: unknown): readonly [boolean] {
    if (typeof occluded !== "boolean") throw new InvalidPayload("occluded: boolean");
    return [occluded] as const;
  },
  hubTouch(scope: unknown, opts: unknown): readonly [TouchScope, { force?: boolean } | undefined] {
    let parsedScope: TouchScope;
    if (
      scope === "subscribed" ||
      scope === "chats" ||
      scope === "refs" ||
      scope === "bots" ||
      scope === "nodes" ||
      scope === "runtimes" ||
      scope === "rules" ||
      scope === "docs" ||
      scope === "blobs" ||
      scope === "tasks" ||
      scope === "runs" ||
      scope === "asks" ||
      scope === "services" ||
      scope === "goals" ||
      scope === "routines" ||
      scope === "tunnels" ||
      scope === "pins" ||
      scope === "stats"
    ) {
      parsedScope = scope;
    } else {
      const r = record(scope, "scope");
      if (r.kind === "chat.messages") {
        parsedScope = { kind: "chat.messages", chatId: id(r.chatId, "chatId") };
      } else if (r.kind === "chats.search") {
        const limit = optId(r.limit, "limit");
        if (limit !== undefined && limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
        const chatKind = optChatKind(r.chatKind);
        parsedScope = { kind: "chats.search", q: text(r.q, "q", 200), ...(chatKind ? { chatKind } : {}), ...(limit !== undefined ? { limit } : {}) };
      } else if (r.kind === "chat.threads") {
        const parentChatId = id(r.parentChatId, "parentChatId");
        const q = r.q === undefined ? undefined : text(r.q, "q", 200);
        let archived: boolean | undefined;
        if (r.archived !== undefined) {
          if (typeof r.archived !== "boolean") throw new InvalidPayload("archived: boolean");
          archived = r.archived;
        }
        const limit = optId(r.limit, "limit");
        if (limit !== undefined && limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
        parsedScope = {
          kind: "chat.threads",
          parentChatId,
          ...(q !== undefined ? { q } : {}),
          ...(archived !== undefined ? { archived } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
      } else if (r.kind === "search.resources") {
        const q = r.q === undefined ? "" : text(r.q, "q", 200);
        const scope = r.scope === undefined ? undefined : text(r.scope, "scope", 64);
        const limit = optId(r.limit, "limit");
        if (limit !== undefined && limit > 25) throw new InvalidPayload("limit: at most 25");
        parsedScope = { kind: "search.resources", q, ...(scope ? { scope } : {}), ...(limit !== undefined ? { limit } : {}) };
      } else if (r.kind === "form.detail") {
        const [formId] = validate.form(r.formId);
        parsedScope = { kind: "form.detail", formId };
      } else if (r.kind === "node.stt") {
        const [node] = validate.nodeStt(r.node);
        parsedScope = { kind: "node.stt", node };
      } else if (r.kind === "node.logs") {
        parsedScope = nodeLogsSpec(r);
      } else if (r.kind === "doc.detail") {
        const path = text(r.path, "path", 512);
        const version = r.version === undefined ? undefined : text(r.version, "version", 128);
        parsedScope = { kind: "doc.detail", path, ...(version ? { version } : {}) };
      } else if (r.kind === "doc.log") {
        parsedScope = { kind: "doc.log", path: text(r.path, "path", 512) };
      } else if (r.kind === "doc.comments") {
        const path = text(r.path, "path", 512);
        const version = r.version === undefined ? undefined : text(r.version, "version", 128);
        parsedScope = { kind: "doc.comments", path, ...(version ? { version } : {}) };
      } else if (r.kind === "blob.meta") {
        const sha256 = text(r.sha256, "sha256", 64).toLowerCase();
        if (!SHA.test(sha256)) throw new InvalidPayload("sha256: 64 hex digits");
        parsedScope = { kind: "blob.meta", sha256 };
      } else if (r.kind === "task.detail") {
        parsedScope = { kind: "task.detail", taskId: id(r.taskId, "taskId") };
      } else if (r.kind === "task.events") {
        parsedScope = { kind: "task.events", taskId: id(r.taskId, "taskId") };
      } else if (r.kind === "task.runs") {
        parsedScope = { kind: "task.runs", taskId: id(r.taskId, "taskId") };
      } else if (r.kind === "run.log") {
        parsedScope = { kind: "run.log", ...runKey(r) };
      } else if (r.kind === "run.meta") {
        parsedScope = { kind: "run.meta", ...runKey(r) };
      } else if (r.kind === "tasks.list") {
        parsedScope = tasksListSpec(r);
      } else if (r.kind === "runs.list") {
        parsedScope = runsListSpec(r);
      } else if (r.kind === "asks.list") {
        parsedScope = asksListSpec(r);
      } else if (r.kind === "tunnels.detail") {
        parsedScope = { kind: "tunnels.detail", tunnelId: text(r.tunnelId, "tunnelId", 128) };
      } else if (r.kind === "stats") {
        const metric = r.metric;
        if (metric !== undefined && metric !== "cost" && metric !== "history" && metric !== "attention" && metric !== "flow") {
          throw new InvalidPayload("metric: cost, history, attention, or flow");
        }
        parsedScope = { kind: "stats", ...(metric ? { metric } : {}) };
      } else {
        throw new InvalidPayload("scope: unknown touch scope");
      }
    }
    if (opts === undefined) return [parsedScope, undefined] as const;
    const o = record(opts, "opts");
    if (o.force !== undefined && typeof o.force !== "boolean") throw new InvalidPayload("opts.force: boolean");
    return [parsedScope, o.force !== undefined ? { force: o.force } : undefined] as const;
  },
  hubAction(action: unknown): readonly [HubAction] {
    const r = record(action, "action");
    if (typeof r.type !== "string" || !Object.prototype.hasOwnProperty.call(hubActionValidators, r.type)) {
      throw new InvalidPayload("action.type: unknown hub action");
    }
    return [hubActionValidators[r.type as HubAction["type"]](r)] as const;
  },
  widgetLoadManifest(manifestRef: unknown): readonly [string] {
    if (typeof manifestRef !== "string" || !manifestRef.trim() || manifestRef.length > 512) {
      throw new InvalidPayload("manifestRef: non-empty string up to 512 chars");
    }
    return [manifestRef.trim()] as const;
  },
  widgetMount(paneId: unknown, opts: unknown): readonly [string, WidgetMountOptions] {
    if (typeof paneId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(paneId)) {
      throw new InvalidPayload("paneId: valid pane id");
    }
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      throw new InvalidPayload("opts: an object");
    }
    const r = opts as Record<string, unknown>;
    if (!r.manifest || typeof r.manifest !== "object" || Array.isArray(r.manifest)) {
      throw new InvalidPayload("opts.manifest: an object");
    }
    if (typeof r.configRev !== "number" || !Number.isSafeInteger(r.configRev) || r.configRev < 1) {
      throw new InvalidPayload("opts.configRev: positive integer");
    }
    if (!r.config || typeof r.config !== "object" || Array.isArray(r.config)) {
      throw new InvalidPayload("opts.config: an object");
    }
    if (!r.bindings || typeof r.bindings !== "object" || Array.isArray(r.bindings)) {
      throw new InvalidPayload("opts.bindings: an object");
    }
    const b = r.bounds as Record<string, unknown> | undefined;
    if (!b || typeof b !== "object" || typeof b.x !== "number" || typeof b.y !== "number" || typeof b.width !== "number" || typeof b.height !== "number") {
      throw new InvalidPayload("opts.bounds: {x, y, width, height}");
    }
    const theme = r.theme === "light" ? "light" : "dark";
    return [
      paneId,
      {
        manifest: r.manifest as WidgetManifest,
        configRev: r.configRev,
        config: r.config as Record<string, unknown>,
        bindings: r.bindings as Record<string, unknown>,
        ...(r.uiState && typeof r.uiState === "object" && !Array.isArray(r.uiState) ? { uiState: r.uiState as Record<string, unknown> } : {}),
        theme,
        reducedMotion: !!r.reducedMotion,
        focused: !!r.focused,
        visible: r.visible !== false,
        ...(r.overlay === true ? { overlay: true } : {}),
        bounds: {
          x: Math.round(b.x),
          y: Math.round(b.y),
          width: Math.max(0, Math.round(b.width)),
          height: Math.max(0, Math.round(b.height)),
        },
      },
    ] as const;
  },
  widgetUpdateConfig(
    paneId: unknown,
    next: unknown,
  ): readonly [string, { configRev: number; config: Record<string, unknown>; bindings: Record<string, unknown> }] {
    if (typeof paneId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(paneId)) {
      throw new InvalidPayload("paneId: valid pane id");
    }
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      throw new InvalidPayload("next: an object");
    }
    const r = next as Record<string, unknown>;
    if (typeof r.configRev !== "number" || !Number.isSafeInteger(r.configRev) || r.configRev < 1) {
      throw new InvalidPayload("next.configRev: positive integer");
    }
    if (!r.config || typeof r.config !== "object" || Array.isArray(r.config)) {
      throw new InvalidPayload("next.config: an object");
    }
    if (!r.bindings || typeof r.bindings !== "object" || Array.isArray(r.bindings)) {
      throw new InvalidPayload("next.bindings: an object");
    }
    return [paneId, { configRev: r.configRev, config: r.config as Record<string, unknown>, bindings: r.bindings as Record<string, unknown> }] as const;
  },
  widgetUpdateEnv(
    paneId: unknown,
    patch: unknown,
  ): readonly [string, { theme?: "dark" | "light"; reducedMotion?: boolean; focused?: boolean; visible?: boolean }] {
    if (typeof paneId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(paneId)) {
      throw new InvalidPayload("paneId: valid pane id");
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new InvalidPayload("patch: an object");
    }
    const r = patch as Record<string, unknown>;
    return [
      paneId,
      {
        ...(r.theme === "dark" || r.theme === "light" ? { theme: r.theme } : {}),
        ...(typeof r.reducedMotion === "boolean" ? { reducedMotion: r.reducedMotion } : {}),
        ...(typeof r.focused === "boolean" ? { focused: r.focused } : {}),
        ...(typeof r.visible === "boolean" ? { visible: r.visible } : {}),
      },
    ] as const;
  },
};

/** What can be pinned to the phone: a widget or a doc, by its reference. */
const pinItem = (v: unknown) => {
  const item = text(v, "item", 1024);
  if (!pinSizes(item).length) throw new InvalidPayload("item: a widget or doc that can be pinned");
  return item;
};
const pinPlace = (r: Record<string, unknown>): PinSetBody => {
  const size = PIN_SIZES.find((s) => s === r.size);
  if (r.size !== undefined && !size) throw new InvalidPayload("size: small, wide or large");
  return { ...(size ? { size } : {}), ...(r.before === null ? { before: null } : r.before !== undefined ? { before: pinItem(r.before) } : {}) };
};

/**
 * Compile-time exhaustive validator map for every `HubAction["type"]` in
 * `@axe-os/data-hub`. Adding a new hub action without adding its validator here
 * is a typecheck error.
 */
type HubActionValidators = {
  [K in HubAction["type"]]: (r: Record<string, unknown>) => Extract<HubAction, { type: K }>;
};

/** The runtime a change names, and its node. */
const runtimeOf = (r: Record<string, unknown>) => ({ name: name(r.name, "name"), ...onNode(r.node) });

const hubActionValidators: HubActionValidators = {
  sendMessage(r) {
    const [m] = validate.sendMessage(r);
    return { type: "sendMessage", ...m };
  },
  editMessage(r) {
    const [chatId, msgId, body] = validate.editMessage(r.chatId, r.msgId, r.body);
    return { type: "editMessage", chatId, msgId, body };
  },
  pressButton(r) {
    const [chatId, msgId, data, idempotencyKey] = validate.pressButton(r.chatId, r.msgId, r.data, r.idempotencyKey);
    return { type: "pressButton", chatId, msgId, data, idempotencyKey };
  },
  openThread(r) {
    const [chatId, msgId] = validate.chatMsg(r.chatId, r.msgId);
    return { type: "openThread", chatId, msgId };
  },
  startThread(r) {
    const [m] = validate.sendMessage(r);
    let title: string | undefined;
    if (r.title !== undefined) title = text(r.title, "title", 200);
    return { type: "startThread", ...m, ...(title !== undefined ? { title } : {}) };
  },
  stopRun(r) {
    return { type: "stopRun", chatId: id(r.chatId, "chatId") };
  },
  updateChat(r) {
    const [chatId, body] = validate.updateChat(r.chatId, r.body);
    return { type: "updateChat", chatId, body };
  },
  pairChat(r) {
    const [bot] = validate.pairChat(r.bot);
    return { type: "pairChat", bot };
  },
  markRead(r) {
    const [chatId, seq] = validate.markRead(r.chatId, r.seq);
    return { type: "markRead", chatId, seq };
  },
  loadOlderMessages(r) {
    const chatId = id(r.chatId, "chatId");
    const limit = optId(r.limit, "limit");
    if (limit !== undefined && limit > 500) throw new InvalidPayload("limit: at most 500");
    return { type: "loadOlderMessages", chatId, ...(limit !== undefined ? { limit } : {}) };
  },
  findMessages(r) {
    const chatId = id(r.chatId, "chatId");
    const before = optId(r.before, "before");
    return { type: "findMessages", chatId, q: text(r.q, "q", 4000), ...(before !== undefined ? { before } : {}) };
  },
  loadMessagesUntil(r) {
    const chatId = id(r.chatId, "chatId");
    const targetId = id(r.targetId, "targetId");
    const limit = optId(r.limit, "limit");
    if (limit !== undefined && limit > 500) throw new InvalidPayload("limit: at most 500");
    return { type: "loadMessagesUntil", chatId, targetId, ...(limit !== undefined ? { limit } : {}) };
  },
  loadOlderRunLog(r) {
    return { type: "loadOlderRunLog", ...runKey(r) };
  },
  resetRunLog(r) {
    return { type: "resetRunLog", ...runKey(r) };
  },
  loadMoreChats(r) {
    const q = text(r.q, "q", 200);
    const limit = optId(r.limit, "limit");
    if (limit !== undefined && limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
    const chatKind = optChatKind(r.chatKind);
    return { type: "loadMoreChats", q, ...(chatKind ? { chatKind } : {}), ...(limit !== undefined ? { limit } : {}) };
  },
  loadMoreThreads(r) {
    const parentChatId = id(r.parentChatId, "parentChatId");
    const q = r.q === undefined ? undefined : text(r.q, "q", 200);
    let archived: boolean | undefined;
    if (r.archived !== undefined) {
      if (typeof r.archived !== "boolean") throw new InvalidPayload("archived: boolean");
      archived = r.archived;
    }
    const limit = optId(r.limit, "limit");
    if (limit !== undefined && limit > CHAT_PAGE_MAX) throw new InvalidPayload(`limit: at most ${CHAT_PAGE_MAX}`);
    return {
      type: "loadMoreThreads",
      parentChatId,
      ...(q !== undefined ? { q } : {}),
      ...(archived !== undefined ? { archived } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  },
  loadMoreResources(r) {
    const q = text(r.q, "q", 200);
    let kinds: ("bot" | "task" | "doc" | "blob")[] | undefined;
    if (r.kinds !== undefined) {
      if (!Array.isArray(r.kinds) || r.kinds.length > 4) throw new InvalidPayload("kinds: array of up to 4 kinds");
      kinds = r.kinds.map((k) => {
        if (k !== "bot" && k !== "task" && k !== "doc" && k !== "blob") {
          throw new InvalidPayload("kinds: expected bot, task, doc, or blob");
        }
        return k;
      });
    }
    const scope = r.scope === undefined ? undefined : text(r.scope, "scope", 64);
    const limit = optId(r.limit, "limit");
    if (limit !== undefined && limit > 25) throw new InvalidPayload("limit: at most 25");
    return {
      type: "loadMoreResources",
      q,
      ...(kinds ? { kinds } : {}),
      ...(scope ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  },
  createBot(r) {
    const [bot] = validate.createBot(r.bot);
    return { type: "createBot", bot };
  },
  renameBot(r) {
    const [bot, to] = validate.renameBot(r.bot, r.to);
    return { type: "renameBot", bot, to };
  },
  addRuntime(r) {
    const [harness] = validate.harness(r.harness);
    return { type: "addRuntime", harness, ...onNode(r.node) };
  },
  installRuntime(r) {
    const [harness] = validate.harness(r.harness);
    return { type: "installRuntime", harness, ...onNode(r.node) };
  },
  loginRuntime(r) {
    const [rtName, how] = validate.loginRuntime(r.name, { method: r.method, ...(r.provider !== undefined ? { provider: r.provider } : {}) });
    return { type: "loginRuntime", name: rtName, method: how.method, ...(how.provider !== undefined ? { provider: how.provider } : {}), ...onNode(r.node) };
  },
  submitForm(r) {
    const [formId, sealed] = validate.submitForm(r.formId, r.sealed);
    return { type: "submitForm", formId, sealed };
  },
  setNodeStt(r) {
    const [node, model] = validate.setNodeStt(r.node, r.model);
    return { type: "setNodeStt", node, model };
  },
  installNodeStt(r) {
    const [node, model] = validate.nodeSttModel(r.node, r.model);
    return { type: "installNodeStt", node, model };
  },
  cancelNodeStt(r) {
    const [node, model] = validate.nodeSttModel(r.node, r.model);
    return { type: "cancelNodeStt", node, model };
  },
  removeNodeStt(r) {
    const [node, model] = validate.nodeSttModel(r.node, r.model);
    return { type: "removeNodeStt", node, model };
  },
  addPin(r) {
    return { type: "addPin", item: pinItem(r.item), ...pinPlace(r) };
  },
  setPin(r) {
    return { type: "setPin", item: pinItem(r.item), ...pinPlace(r) };
  },
  removePin(r) {
    return { type: "removePin", item: pinItem(r.item) };
  },
  readInbox(r) {
    const upto = id(r.upto, "upto");
    if (r.all === true) return { type: "readInbox", all: true, upto };
    const group = text(r.group, "group", 256);
    if (!group) throw new InvalidPayload("group: required unless all is true");
    return { type: "readInbox", group, upto };
  },
  archiveInbox(r) {
    const group = text(r.group, "group", 256);
    if (!group) throw new InvalidPayload("group: required");
    const upto = id(r.upto, "upto");
    return { type: "archiveInbox", group, upto };
  },
  unarchiveInbox(r) {
    const raw = record(r.body, "body");
    const group = text(raw.group, "body.group", 256);
    if (!group) throw new InvalidPayload("body.group: required");
    let archived: number[] | undefined;
    if (raw.archived !== undefined && raw.archived !== null) {
      if (!Array.isArray(raw.archived) || raw.archived.length > 5000) throw new InvalidPayload("body.archived: array of ids");
      archived = raw.archived.map((n, i) => id(n, `body.archived[${i}]`));
    }
    let read: number[] | undefined;
    if (raw.read !== undefined) {
      if (!Array.isArray(raw.read) || raw.read.length > 5000) throw new InvalidPayload("body.read: array of ids");
      read = raw.read.map((n, i) => id(n, `body.read[${i}]`));
    }
    let mark: { from: number; to: number } | undefined;
    if (raw.mark !== undefined && raw.mark !== null) {
      const m = record(raw.mark, "body.mark");
      const from = typeof m.from === "number" && Number.isSafeInteger(m.from) && m.from >= 0 ? m.from : -1;
      if (from < 0) throw new InvalidPayload("body.mark.from: non-negative integer");
      const to = id(m.to, "body.mark.to");
      mark = { from, to };
    }
    return {
      type: "unarchiveInbox",
      body: {
        group,
        ...(archived !== undefined ? { archived } : {}),
        ...(read !== undefined ? { read } : {}),
        ...(mark !== undefined ? { mark } : {}),
      },
    };
  },
  unreadInbox(r) {
    const group = text(r.group, "group", 256);
    if (!group) throw new InvalidPayload("group: required");
    return { type: "unreadInbox", group };
  },
  listInboxEvents(r) {
    const group = text(r.group, "group", 256);
    if (!group) throw new InvalidPayload("group: required");
    const before = r.before !== undefined ? id(r.before, "before") : undefined;
    let archived: boolean | undefined;
    if (r.archived !== undefined) {
      if (typeof r.archived !== "boolean") throw new InvalidPayload("archived: boolean");
      archived = r.archived;
    }
    return {
      type: "listInboxEvents",
      group,
      ...(before !== undefined ? { before } : {}),
      ...(archived !== undefined ? { archived } : {}),
    };
  },
  editBot(r) {
    return { type: "editBot", bot: botName(r.bot, "bot"), edit: botEdit(r.edit), ...(r.expect !== undefined ? { expect: botExpect(r.expect) } : {}) };
  },
  pauseBot: (r) => ({ type: "pauseBot", bot: botName(r.bot, "bot") }),
  resumeBot: (r) => ({ type: "resumeBot", bot: botName(r.bot, "bot") }),
  stopBot: (r) => ({ type: "stopBot", bot: botName(r.bot, "bot") }),
  resetBot: (r) => ({ type: "resetBot", bot: botName(r.bot, "bot") }),
  archiveBot(r) {
    return { type: "archiveBot", bot: botName(r.bot, "bot"), ...(r.transferTo !== undefined ? { transferTo: botName(r.transferTo, "transferTo") } : {}) };
  },
  unarchiveBot: (r) => ({ type: "unarchiveBot", bot: botName(r.bot, "bot") }),
  connectTelegram(r) {
    return { type: "connectTelegram", bot: botName(r.bot, "bot"), token: telegramToken(r.token), ...optBool(r, ["takeOver"]) };
  },
  editTelegram(r) {
    const e = record(r.edit, "edit");
    const edit: TelegramEdit = optBool(e, ["enabled", "ops", "new_bot", "take_over"]);
    if (e.options !== undefined) {
      const { thinking_activity } = optBool(record(e.options, "options"), ["thinking_activity"]);
      if (thinking_activity === undefined) throw new InvalidPayload("options: thinking_activity");
      edit.options = { thinking_activity };
    }
    if (e.token !== undefined) edit.token = telegramToken(e.token);
    return { type: "editTelegram", bot: botName(r.bot, "bot"), edit };
  },
  pairTelegram: (r) => ({ type: "pairTelegram", bot: botName(r.bot, "bot") }),
  disconnectTelegram: (r) => ({ type: "disconnectTelegram", bot: botName(r.bot, "bot") }),
  resetTelegramOwner: () => ({ type: "resetTelegramOwner" }),
  createJoinCode: (r) => ({ type: "createJoinCode", ...optText(r, ["name"], 128) }),
  createPairingCode: () => ({ type: "createPairingCode" }),
  drainNode: (r) => ({ type: "drainNode", node: validate.nodeStt(r.node)[0], ...optBool(r, ["stopServices"]) }),
  undrainNode: (r) => ({ type: "undrainNode", node: validate.nodeStt(r.node)[0] }),
  migrateNode(r) {
    return { type: "migrateNode", node: validate.nodeStt(r.node)[0], to: validate.nodeStt(r.to)[0], why: required(r.why, "why", ROLE_CAP), ...optBool(r, ["dryRun", "stop", "oldNodeStopped"]) };
  },
  labelNode: (r) => ({ type: "labelNode", node: validate.nodeStt(r.node)[0], add: names(r.add, "add"), remove: names(r.remove, "remove") }),
  rotateNodeKey(r) {
    const grace = r.graceSeconds;
    if (grace !== undefined && (typeof grace !== "number" || !Number.isSafeInteger(grace) || grace < 0)) throw new InvalidPayload("graceSeconds: 0 or more");
    return { type: "rotateNodeKey", node: validate.nodeStt(r.node)[0], ...(grace !== undefined ? { graceSeconds: grace } : {}) };
  },
  reconcileNode: (r) => ({ type: "reconcileNode", node: validate.nodeStt(r.node)[0], note: required(r.note, "note", ROLE_CAP) }),
  removeNode: (r) => ({ type: "removeNode", node: validate.nodeStt(r.node)[0], ...optBool(r, ["force"]), ...optText(r, ["note"], ROLE_CAP) }),
  cancelAddRuntime: (r) => ({ type: "cancelAddRuntime", ...runtimeOf(r) }),
  checkRuntime: (r) => ({ type: "checkRuntime", ...runtimeOf(r) }),
  retryRuntime: (r) => ({ type: "retryRuntime", ...runtimeOf(r) }),
  upgradeRuntime: (r) => ({ type: "upgradeRuntime", ...runtimeOf(r) }),
  nameRuntime: (r) => ({ type: "nameRuntime", ...runtimeOf(r), displayName: text(r.displayName, "displayName", 128) }),
  removeRuntime: (r) => ({ type: "removeRuntime", ...runtimeOf(r) }),
  addRule: (r) => ({ type: "addRule", rule: newRule(r.rule) }),
  removeRule: (r) => ({ type: "removeRule", id: id(r.id, "id") }),
};

export const HUB_ACTION_TYPES = Object.keys(hubActionValidators) as readonly HubAction["type"][];
