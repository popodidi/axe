/**
 * An in-memory axe server behind the preload's API (`AxeApi`), for the
 * renderer's model-based tests and the browser lab: the wire contract's
 * semantics (owner reads every chat but writes only where a member, threads
 * one layer deep off a direct chat, idempotent sends and presses), its
 * events, and switches the test flips: connection state, a held reply, a
 * failing method. Drafts go to a `disk` map that outlives the API, so a
 * test can "restart" the app on the same disk.
 */
import type { NodeDetail, Rule } from "@axe-os/api-types";
import { nodeDetail } from "./nodes";
import type { Field } from "@axe/sealed-form";
import { type ManageAction, AxeDataHub, type HubAction, type HubEvent, type TouchScope, type ViewPatch, type ViewSpec } from "@axe-os/data-hub";
import type { BotChannel, BotDetail } from "@axe-os/api-types";
import type { Attachment, BotSummary, BotView, Chat, ChatMessage, ChatPage, ChatQuery, FormState, FormSubmitted, Member, NewBot, NodeSummary, NotificationSink, Subscription, ResolvedRef, RuntimeReport, RuntimesView, WebLogin } from "../shared/api-types";
import { HubIpcBridge, type WebContentsLike } from "../main/hub/hub-ipc-bridge";
import type { CliEntry, CliInstallOptions, CliInstallResult, CliStatus } from "../shared/cli";
import type { RuleBody, RuleTarget } from "../shared/notify-rules";
import { EMPTY_RC_DRIVE, type RcAnswer, type RcConsentDecision, type RcDriveView, type RcUiCall, type RcUiReply } from "../shared/rc";
import type { FindInView, FoundInView, AppKeyEvent, AxeApi, CloseActivePaneCommand, ConnState, LinkMenuPick, MenuLink, MessageEditBody, NewTabCommand, OpenTarget, PlacementOf, SelectTabCommand, Result, SettingsSection, SinkChange, WindowState } from "../shared/ipc";
import { blobUrl } from "../shared/ipc";
import { browserPartitionForProfile, clampBrowserZoom, validateBrowserUrl, type BrowserBounds, type BrowserEvent, type BrowserMountOptions, type BrowserNavAction, type BrowserNavigateTarget, type BrowserPaneState } from "../shared/browser";
import { DEFAULT_NOTIFICATIONS, DEFAULT_RC, type Activation, type AppSettingsPatch, type NewProfile, type NodeEnrollment, type NodeLeave, type PairingRequest, type ProbeResult, type ProfilePatch, type ProfilesState, type ProfileView } from "../shared/profiles";
import { FRESH_UI_STATE } from "../shared/fresh-ui-state";
import { CAP, type BridgeEvent } from "@axe-os/client-core";
import { UPDATE_IDLE, type UpdateRelease, type UpdateState } from "../shared/updates";
import type { LiveText, Transcribed, VoiceAudio } from "../shared/voice";
import { DEFAULT_STT_MODEL, localStt, PARAKEET, type LocalStt, type SttModel, type SttView } from "../shared/stt";
import type { Microphone, Recorder, Recording } from "../renderer/recorder";
import { titleOf } from "../shared/issue";
import type { PrivacyApi, PrivacyState, ReportChoice, ReportParts, ReportView } from "../shared/privacy";
import { MockNode } from "./mock-node";

const T0 = Date.parse("2026-12-15T09:00:00Z");

export type Call = { method: string; args: unknown[] };
type Held = { resolve: () => void };

const member = (principal: string): Member => ({ principal, role: principal === "owner" ? "owner" : "member", joined_at: "2026-12-15T09:00:00Z", left_at: null, read_seq: 0 });

export function chatOf(id: number, members: string[], extra: Partial<Chat> = {}): Chat {
  return {
    id,
    title: members.filter((m) => m.startsWith("bot:")).map((m) => m.slice(4)).join(", "),
    kind: "direct",
    created_by: members[0],
    policy: { bot_wake: "all" },
    archived_at: null,
    created_at: "2026-12-15T09:00:00Z",
    updated_at: "2026-12-15T09:00:00Z",
    members: members.map(member),
    last_message: null,
    unread: 0,
    status: "idle",
    parent_chat_id: null,
    root_message_id: null,
    ...extra,
  };
}

export const botOf = (name: string, extra: Partial<BotSummary> = {}): BotSummary => ({ name, agent: "claude-1", state: "active", archived: false, live_run: null, ...extra });

/** The cross-platform speech models (`transcribe::MODELS`), `installed` ones installed. */
export function sttModels(...installed: string[]): SttModel[] {
  const all: [string, string, string, number][] = [
    ["sensevoice-small", "SenseVoice Small", "Fast on any CPU; good Chinese, fair English terms", 180_506_701],
    ["whisper-small", "Whisper Small", "Balanced; 99 languages, fast with Metal", 191_847_892],
    ["whisper-large-v3-turbo", "Whisper Large v3 Turbo", "Most accurate English terms; slow on CPU, needs ~2 GB RAM", 575_804_000],
  ];
  return all.map(([id, label, blurb, sizeBytes]) => ({ id, label, blurb, sizeBytes, status: installed.includes(id) ? "installed" : "not_installed" }));
}

/** As `rule::list` orders them: the most conditions, then the highest priority, then the newest. */
const inOrder = (rules: readonly Rule[]) => {
  const keys = (r: Rule) => Object.values(r.match).filter(Boolean).length;
  return [...rules].sort((a, b) => keys(b) - keys(a) || b.priority - a.priority || b.id - a.id);
};

export class MockApi implements AxeApi {
  chats: Chat[] = [];
  /** The server's bots (`GET /api/bots`); pairing with one opens its chat. */
  bots: BotSummary[] = [];
  /** Every bot `createBot` made, as sent. */
  created: NewBot[] = [];
  /** The status a taken bot name answers (409, or 400 as servers do today). */
  nameTakenStatus = 400;
  messages = new Map<number, ChatMessage[]>();
  calls: Call[] = [];
  state: ConnState;
  /** Methods that answer with this error instead. */
  failing = new Map<string, { status: number; error: string }>();
  /** Methods whose replies wait for `release()`. */
  holding = new Set<string>();
  held: Held[] = [];
  private next = 100;
  private keys = new Map<string, number>();
  /** The profiles side: one active local profile unless `noProfiles`. */
  profiles: ProfilesState;
  /** What a connection test answers. */
  probe: ProbeResult = { status: "connected", host: "axe.example.com", serverVersion: "0.12.0", serverProtocol: 2, capabilities: [CAP.chatWs, CAP.threads], missing: [] };
  /** Whether an axe server answers on loopback (first-run subtitle). */
  localRunning = false;
  /** The `axe` command in PATH: none yet, a bundled one to link. */
  cli: CliStatus = cliStatus([]);
  /** Every key the renderer handed over (it must never show one again). */
  keysSent: string[] = [];
  /** The enrolled nodes (`GET /api/nodes`): one connected node by default. */
  nodes: NodeSummary[] = [{ name: "mac", state: "active", connected: true }];
  /** `GET /api/runtime-config` replies by `bot:<name>` / `task:<id>` (their `plan` and `tuples` are the placement); none: no placement. */
  placements = new Map<string, unknown>();
  /** The rules (`GET /api/rules`), in any order: the mock lists them as the server does. */
  rules: Rule[] = [];
  /** The node's runtimes: one signed in by default. */
  runtimes: RuntimeReport[] = [runtimeOf("claude-code", "claude-1", true)];
  /** `GET /api/runtimes?node=` by node; a node without an entry answers `runtimes`, `null` fails. */
  /** More of the report and its server than the first run reads (`managed`, `key`, a CLI's version…), laid over the view. */
  runtimesExtra: Partial<RuntimesView> = {};
  /** Routes this server does not have: every action on them gets its router's 404. */
  missingRoutes = new Set<string>();
  nodeRuntimes = new Map<string, RuntimeReport[] | null>();
  /** The node each runtime change named, in order (`undefined`: none). */
  readonly named: (string | undefined)[] = [];
  /** Harnesses whose CLI the node lacks; `installing` ones were asked for. */
  notInstalled = new Set<string>();
  installing = new Set<string>();
  /** How much of a running install is here, by harness. */
  installPercent = new Map<string, number>();
  failedLogins = new Map<string, { message: string; at: number }>();
  private failedAt = 0;
  /** A node before v0.18: it reports no failed logins. */
  oldNode = false;
  /** A failed CLI install's error, by harness (the view's `clis`). */
  installErrors = new Map<string, string>();
  /** The next login's form: a forged signature, or already expired. */
  nextForm: "ok" | "forged" | "expired" = "ok";
  /** The next submitted sign-in fails the node's login check. */
  probeFails = false;
  /** Open forms by id: what the node signed, for opening the reply. */
  forms = new Map<string, { runtime: string; expires: string; expiresAt: number; card?: { chat: number; message: number }; state?: string }>();
  /** Every sealed reply the node opened: its form, runtime and values. */
  submitted: { form: string; runtime: string; values: Record<string, unknown> }[] = [];
  /** Every sealed reply as it crossed (to check no secret went in clear). */
  sealedSent: string[] = [];
  private node: Promise<MockNode> | null = null;
  private formSeq = 0;
  /** Desktop's own updates: a packaged unsigned build, nothing newer yet. */
  updates: UpdateState = { ...UPDATE_IDLE("unsigned", "beta", "0.12.0"), phase: "up_to_date" };
  /** What the next update check finds (null: nothing newer). */
  nextRelease: UpdateRelease | null = null;
  /** The `axe-desktop://connect` link waiting for an answer. */
  pairing: PairingRequest | null = null;
  /** Node names the server already has: a new local node gets a suffix. */
  takenNodes = new Set<string>(["macbook-pro"]);
  /** This Mac's host name (the name a new local node asks for). */
  hostName = "macbook-pro";
  /** Nodes removed on the server through Desktop. */
  removedNodes: string[] = [];
  /** What the next voice transcription hears ("" : no speech). */
  transcript = "Hello from voice input";
  /** This Mac's speech models (`axe stt list --local --json`): SenseVoice installed. */
  localModels: SttModel[] = sttModels("sensevoice-small");
  /** Voice input's default (`voice_default`): Parakeet on a Mac that runs it (`parakeetMac`). */
  sttDefault = DEFAULT_STT_MODEL;
  /** This Mac runs Parakeet; `installed` models are on it. */
  parakeetMac(...installed: string[]) {
    this.sttDefault = PARAKEET;
    const status = installed.includes(PARAKEET) ? "installed" : "not_installed";
    this.localModels = [
      ...sttModels(...installed),
      { id: PARAKEET, label: "Parakeet v2", blurb: "Accurate and fast for English; English only", sizeBytes: 464_413_247, languages: ["en"], status },
    ];
  }
  /** Each node's speech models (`GET /api/nodes/<name>` `stt`). */
  nodeStt = new Map<string, SttView>([["mac", { configured: null, active: "sensevoice-small", default: "sensevoice-small", models: sttModels("sensevoice-small") }]]);
  private sttCbs = new Set<() => void>();
  private pairingCbs = new Set<(p: PairingRequest) => void>();
  private updateCbs = new Set<(s: UpdateState) => void>();
  private profileCbs = new Set<(s: ProfilesState) => void>();
  private stateCbs = new Set<(s: ConnState) => void>();
  private syncState: import("../shared/ipc").SyncState = { phase: "live", updatedAt: null, waiting: 0, nextTryAt: null };
  private syncCbs = new Set<(s: import("../shared/ipc").SyncState) => void>();
  private windowStateCbs = new Set<(s: WindowState) => void>();
  /** Native window chrome state (macOS windowed default: inset traffic lights). */
  windowState: WindowState = { fullscreen: false, trafficLightsInset: true };
  private eventCbs = new Set<(e: BridgeEvent) => void>();
  private hubPatchCbs = new Set<(p: ViewPatch) => void>();
  private browserEventCbs = new Set<(e: BrowserEvent) => void>();
  private appKeyCbs = new Set<(e: AppKeyEvent) => void>();
  browserViews = new Map<string, BrowserPaneState>();
  private browserOverlayIds = new Set<string>();
  browserOccluded = false;
  /** Real Main-hosted data hub backing `hub*` IPC methods in tests and the browser lab. */
  readonly hub: AxeDataHub;
  readonly hubBridge: HubIpcBridge;
  /** What Main says about telemetry: by default, as in this version, there is nowhere to send to. */
  privacyState: PrivacyState = {
    basic: true, usage: false, serverMax: "usage", macMax: "usage", blocked: "no_address", notice: false, question: null, crashed: false, lastSent: null,
    specUrl: "https://github.com/popodidi/axe/tree/v0.18.0/telemetry",
  };
  /** What the report dialog gets, whoever prepared it. */
  reportParts: ReportParts = {
    code: "AX-7K2M", text: "", by: null, agent: false, system: "Axe 0.18.0 · macOS 26.2 · Apple silicon",
    activity: ["2026-12-15 09:00:00 desktop pane pane=chat change=opened"], errors: ["ENOENT: open '[path hidden]'"], screenshot: null, ticked: ["system"], namesHidden: true,
  };
  /** The reports of this Mac. */
  keptReports: (ReportView & { text?: string })[] = [];
  /** What the link of the next issue has no room for. */
  issueFiles: string[] = [];
  private reportCbs = new Set<() => void>();
  /** The menu's "Report a Problem…". */
  menuReport() {
    this.reportCbs.forEach((cb) => cb());
  }
  private keepReport(r: ReportChoice, openedAt: number | null): ReportView {
    const view = { code: r.code, title: titleOf(r.text), at: 1766800000, agent: false, by: this.reportParts.by, openedAt, text: r.text };
    this.keptReports = [view, ...this.keptReports.filter((k) => k.code !== r.code)];
    return view;
  }
  readonly privacy: PrivacyApi = {
    state: async () => (this.calls.push({ method: "privacy.state", args: [] }), structuredClone(this.privacyState)),
    set: (which, on) =>
      this.reply("privacy.set", [which, on], () => {
        const s = this.privacyState;
        this.privacyState = { ...s, notice: false, question: which === "usage" ? null : s.question, [which]: on, ...(which === "basic" && !on && { usage: false }) };
        return { ok: true, value: structuredClone(this.privacyState) };
      }),
    told: (what, question) =>
      this.reply("privacy.told", [what, question], () => {
        const s = this.privacyState;
        this.privacyState = { ...s, notice: false, ...(what !== "notice" && { question: null }), ...((what === "yes" || what === "no") && { usage: what === "yes" }) };
        return { ok: true, value: structuredClone(this.privacyState) };
      }),
    sample: async () => [
      { label: "Agent run finished", value: "8 min" },
      { label: "Chat opened", value: "6 times" },
      { label: "Message sent", value: "210 ms" },
    ],
    recorded: () => this.reply("privacy.recorded", [], () => ({ ok: true, value: { lines: [...this.reportParts.activity], total: this.reportParts.activity.length, dir: "/Users/me/.local/state/axe/telemetry" } })),
    open: (from) =>
      this.reply("privacy.open", [from], () => {
        const kept = from && "code" in from ? this.keptReports.find((r) => r.code === from.code) : null;
        const text = kept?.text ?? this.reportParts.text;
        return { ok: true, value: { ...structuredClone(this.reportParts), ...(kept && { code: kept.code, text }), ...(from && "blob" in from && { by: from.by, agent: true }) } };
      }),
    keep: (r) => this.reply("privacy.keep", [r], () => ({ ok: true, value: this.keepReport(r, null) })),
    issue: (r) =>
      this.reply("privacy.issue", [r], () => {
        this.keepReport(r, 1766800000);
        const files = [...this.issueFiles, ...(r.parts.includes("screenshot") ? ["screenshot.jpg"] : [])];
        return { ok: true, value: { files, folder: files.length ? `/Users/me/.local/state/axe/telemetry/reports/${r.code}` : null } };
      }),
    reports: () => this.reply("privacy.reports", [], () => ({ ok: true, value: structuredClone(this.keptReports) })),
    remove: (code) => this.reply("privacy.remove", [code], () => ((this.keptReports = this.keptReports.filter((r) => r.code !== code)), { ok: true as const, value: null })),
    error: (message) => void this.calls.push({ method: "privacy.error", args: [message] }),
    onReport: (cb) => (this.reportCbs.add(cb), () => void this.reportCbs.delete(cb)),
  };
  /** Synthetic canvas resource fixtures (for unit tests & Playwright browser lab). */
  docs = new Map<string, import("@axe-os/api-types").DocBody>();
  /** Answers every docs listing instead of `docs` (a failure, or a promise that never settles). */
  docsListReply: Promise<Result<import("@axe-os/api-types").DocEntry[]>> | null = null;
  docLogs = new Map<string, import("@axe-os/api-types").DocVersion[]>();
  docComments = new Map<string, import("@axe-os/api-types").DocCommentList>();
  blobMetas = new Map<string, import("@axe-os/api-types").BlobMeta>();
  blobs = new Map<string, Uint8Array>();
  tasks = new Map<number, import("@axe-os/api-types").Task>();
  /** `GET /api/runs` rows (newest first is the caller's job). */
  runs: import("@axe-os/api-types").TaskRun[] = [];
  /** `GET /api/bot-runs` rows. */
  botRuns: import("@axe-os/api-types").BotRun[] = [];
  /** `GET /api/asks` rows. */
  asks: import("@axe-os/api-types").Ask[] = [];
  /** `GET /api/services` rows. */
  services: import("@axe-os/api-types").Service[] = [];
  /** `GET /api/services/<name>/logs` text by service name (absent: the node has none). */
  serviceLogs = new Map<string, string>();
  /** `GET /api/node/metrics` series by node name (`""`: the primary node). */
  /** What `GET /api/nodes/<name>` says; a node listed without one has no page yet. */
  nodeDetails = new Map<string, NodeDetail>();
  /** The address the server knows for itself. */
  publicAddress: string | null = "https://axe.example.com";
  nodeLogs = new Map<string, string[]>();
  nodeMetrics = new Map<string, import("@axe-os/api-types").NodeSeries>();
  /** `GET /api/goals` rows. */
  goals: import("@axe-os/api-types").Goal[] = [];
  /** `GET /api/routines` rows (the full routine, as the server sends it). */
  routines: Record<string, unknown>[] = [];
  /** `GET /api/routines/:id/tasks` rows by routine id. */
  routineTasks = new Map<number, Record<string, unknown>[]>();
  /** `GET /api/stats/<metric>` replies by `<metric>:<since>` (or `<metric>`). */
  stats = new Map<string, Record<string, unknown>>();
  taskEvents = new Map<number, import("@axe-os/api-types").TaskEvent[]>();
  taskRuns = new Map<number, import("@axe-os/api-types").TaskRun[]>();
  /** Per-run log responder by `task:<id>` or `bot:<id>`: static reply or function handling `(q)` for pagination/live updates. */
  runLogs = new Map<
    string,
    | import("@axe-os/api-types").RunLogReply
    | ((q?: import("@axe-os/api-types").RunLogQuery) => import("@axe-os/api-types").Result<import("@axe-os/api-types").RunLogReply>)
  >();
  /** By `task:<id>` or `bot:<id>`. */
  runMetas = new Map<string, import("@axe-os/api-types").RunMeta>();
  tunnels = new Map<string, import("@axe-os/api-types").TunnelDetail>();
  /** The pins for the phone; null: a server without the list. */
  pins: import("@axe-os/api-types").Pin[] | null = null;
  inbox: import("@axe-os/api-types").InboxList | null = null;
  inboxArchived: import("@axe-os/api-types").InboxList | null = null;
  inboxEventsByGroup = new Map<string, import("@axe-os/api-types").InboxNotification[]>();
  inboxReadError: { status: number; error: string } | null = null;
  inboxArchiveError: { status: number; error: string } | null = null;
  inboxUnarchiveError: { status: number; error: string } | null = null;
  inboxUnreadError: { status: number; error: string } | null = null;
  /** What the server answers to every change of the pins. */
  pinRefusal: { ok: false; status: number; error: string } | null = null;
  workspaces = new Map<string, unknown>();
  /** Per-profile companion/view state (Main's `ui-state.json`). */
  uiStates = new Map<string, unknown>();
  /** Optional persistence key (used by browser lab reload tests). */
  workspaceStorageKey: string | null = null;
  /** Counts of transport reads per resource key (for hub dedupe verification). */
  resourceReads = new Map<string, number>();
  private readonly hubSender: WebContentsLike;

  constructor(
    readonly disk: Map<string, string> = new Map(),
    seed = true,
  ) {
    this.state = {
      status: "connected",
      host: "127.0.0.1:8790",
      principal: "owner",
      capabilities: [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm, CAP.chatFind],
      serverVersion: "0.12.0",
      serverProtocol: 2,
      minProtocol: 0,
      maxBlobBytes: 20 << 20,
    };
    this.profiles = {
      profiles: [localView("this-mac", "This Mac")],
      activation: { activeId: "this-mac", phase: "ready", server: "external", node: "unmanaged" },
      app: { webLinks: "axe", theme: "system", appIcon: "light", notifications: { ...DEFAULT_NOTIFICATIONS }, sttModel: null, rc: { ...DEFAULT_RC, allowedBots: [], mutedBots: [] } },
      edge: false,
      keyStore: "keychain",
    };
    this.hub = new AxeDataHub({
      transport: {
        listChats: () => this.listChats(),
        pageChats: (q) => this.pageChats(q),
        listMessages: (chatId, q) => this.listMessages(chatId, q),
        findMessages: (chatId, q) => this.findMessages(chatId, q),
        resolveRefs: (refs) => this.resolveRefs(refs),
        searchResources: (q) => this.searchResources(q),
        sendMessage: (m) => this.sendMessage(m),
        editMessage: (chatId, msgId, body) => this.editMessage(chatId, msgId, body),
        pressButton: (chatId, msgId, data, idempotencyKey) => this.pressButton(chatId, msgId, data, idempotencyKey),
        openThread: (chatId, msgId) => this.openThread(chatId, msgId),
        startThread: (m) => this.startThread(m),
        stopRun: (chatId) => this.stopRun(chatId),
        updateChat: (chatId, body) => this.updateChat(chatId, body),
        pairChat: (bot) => this.pairChat(bot),
        markRead: (chatId, seq) => this.markRead(chatId, seq),
        listBots: () => this.listBots(),
        createBot: (b) => this.createBot(b),
        getBot: (name) => this.getBot(name),
        renameBot: (bot, to) => this.renameBot(bot, to),
        listNodes: () => this.listNodes(),
        getRuntimes: async (q) => {
          const own = q?.node === undefined ? undefined : this.nodeRuntimes.get(q.node);
          if (own === null) return { ok: false, status: 503, error: "the node did not answer" };
          const r = await this.getRuntimes();
          return r.ok && own ? { ok: true, value: { ...r.value, runtimes: structuredClone(own) } } : r;
        },
        addRuntime: async (h, node) => this.unnamed(node) ?? this.addRuntime(h),
        installRuntime: async (h, node) => this.unnamed(node) ?? this.installRuntime(h),
        loginRuntime: async (n, how, node) => this.unnamed(node) ?? this.loginRuntime(n, how),
        manage: async (a) => ("node" in a || /Runtime$/.test(a.type) ? this.unnamed((a as { node?: string }).node) : null) ?? this.manage(a),
        listRules: async () => {
          const f = this.failing.get("rules.list");
          return f ? { ok: false, status: f.status, error: f.error } : { ok: true, value: structuredClone(inOrder(this.rules)) };
        },
        getForm: (id) => this.getForm(id),
        submitForm: (id, sealed) => this.submitForm(id, sealed),
        getNode: async (name) => {
          const f = this.failing.get("node.detail");
          if (f) return { ok: false, status: f.status, error: f.error };
          const n = this.nodes.find((x) => x.name === name);
          return n ? { ok: true, value: structuredClone({ ...(this.nodeDetails.get(name) ?? nodeDetail(name)), state: n.state, connected: n.connected }) } : { ok: false, status: 404, error: `no node ${name}` };
        },
        getNodeLogs: async (name) => {
          const lines = this.nodeLogs.get(name);
          return lines ? { ok: true, value: { node: name, lines } } : { ok: false, status: 503, error: `node ${name} is not connected (start it with \`axe node\`)` };
        },
        getNodeStt: (node) => this.getNodeStt(node),
        setNodeStt: (node, model) => this.setNodeStt(node, model),
        installNodeStt: (node, model) => this.installNodeStt(node, model),
        cancelNodeStt: (node, model) => this.cancelNodeStt(node, model),
        removeNodeStt: (node, model) => this.removeNodeStt(node, model),
        getDoc: async (path, version) => {
          const key = `doc.detail:${path}:${version ?? ""}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const d = this.docs.get(version ? `${path}@${version}` : path) ?? this.docs.get(path);
          return d ? { ok: true, value: structuredClone(d) } : { ok: false, status: 404, error: `Doc not found: ${path}` };
        },
        listDocs: async (prefix) => {
          const key = `docs.list:${prefix}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          if (this.docsListReply) return this.docsListReply;
          const p = prefix.replace(/^\/+|\/+$/g, "");
          const docs = [...this.docs.entries()]
            .filter(([k]) => !k.includes("@") && (k === p || k.startsWith(`${p}/`)))
            .map(([path, d]) => ({ path, size: (d.content ?? "").length, version: d.version, updated_at: d.updated_at ?? "" }))
            .sort((a, b) => a.path.localeCompare(b.path));
          return { ok: true, value: docs };
        },
        getDocLog: async (path) => {
          const key = `doc.log:${path}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          return { ok: true, value: structuredClone(this.docLogs.get(path) ?? []) };
        },
        getDocComments: async (path, version) => {
          const key = `doc.comments:${path}:${version ?? ""}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          return { ok: true, value: structuredClone(this.docComments.get(path) ?? { comments: [] }) };
        },
        getBlobMeta: async (sha256) => {
          const sha = sha256.toLowerCase();
          const key = `blob.meta:${sha}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const m = this.blobMetas.get(sha);
          return m ? { ok: true, value: structuredClone(m) } : { ok: false, status: 404, error: `Blob not found: ${sha.slice(0, 12)}` };
        },
        getTask: async (taskId) => {
          const key = `task.detail:${taskId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const t = this.tasks.get(taskId);
          return t ? { ok: true, value: structuredClone(t) } : { ok: false, status: 404, error: `Task #${taskId} not found` };
        },
        getTaskEvents: async (taskId) => {
          const key = `task.events:${taskId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const f = this.failing.get(key) ?? this.failing.get("task.events");
          if (f) return { ok: false, status: f.status, error: f.error };
          return { ok: true, value: structuredClone(this.taskEvents.get(taskId) ?? []) };
        },
        listTasks: async () => {
          this.resourceReads.set("tasks.list", (this.resourceReads.get("tasks.list") ?? 0) + 1);
          return { ok: true, value: structuredClone([...this.tasks.values()]) };
        },
        listRuns: async (q) => {
          this.resourceReads.set("runs.list", (this.resourceReads.get("runs.list") ?? 0) + 1);
          return { ok: true, value: structuredClone(this.runs.filter((r) => !q?.live || r.live)) };
        },
        listBotRuns: async (q) => {
          this.resourceReads.set("bot-runs.list", (this.resourceReads.get("bot-runs.list") ?? 0) + 1);
          return { ok: true, value: structuredClone(this.botRuns.filter((r) => (!q?.live || r.live) && (!q?.bot || r.bot === q.bot) && (!q?.context || r.context === q.context)).slice(0, q?.limit)) };
        },
        listAsks: async (q) => {
          this.resourceReads.set("asks.list", (this.resourceReads.get("asks.list") ?? 0) + 1);
          return { ok: true, value: structuredClone(this.asks.filter((a) => !q?.unrated || !a.rating)) };
        },
        listServices: async (q) => {
          this.resourceReads.set("services.list", (this.resourceReads.get("services.list") ?? 0) + 1);
          const f = this.failing.get("services.list");
          if (f) return { ok: false, status: f.status, error: f.error };
          return { ok: true, value: structuredClone(this.services.filter((s) => !q?.owner || q.owner === (s.owner ?? `bot:${s.bot}`))) };
        },
        getServiceLog: async (name) => {
          this.resourceReads.set(`service.logs:${name}`, (this.resourceReads.get(`service.logs:${name}`) ?? 0) + 1);
          const text = this.serviceLogs.get(name);
          return { ok: true, value: text === undefined ? { text: null, unavailable: "Log not registered on this node" } : { text, unavailable: null } };
        },
        getNodeMetrics: async (q) => {
          const key = `node.metrics:${q?.node ?? ""}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const v = this.nodeMetrics.get(q?.node ?? "");
          return v ? { ok: true, value: structuredClone(v) } : { ok: false, status: 404, error: "no samples" };
        },
        listGoals: async (q) => {
          this.resourceReads.set("goals.list", (this.resourceReads.get("goals.list") ?? 0) + 1);
          return { ok: true, value: structuredClone(this.goals.filter((g) => !q?.bot || g.owner === `bot:${q.bot}`)) };
        },
        listRoutines: async (q) => {
          this.resourceReads.set("routines.list", (this.resourceReads.get("routines.list") ?? 0) + 1);
          return { ok: true, value: structuredClone(this.routines.filter((r) => !q?.owner || r.owner === q.owner)) };
        },
        listRoutineTasks: async (routineId) => {
          const key = `routine.tasks:${routineId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const f = this.failing.get(key) ?? this.failing.get("routine.tasks");
          if (f) return { ok: false, status: f.status, error: f.error };
          return { ok: true, value: structuredClone(this.routineTasks.get(routineId) ?? []) };
        },
        getStats: async (metric, q) => {
          const key = `stats.${metric}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const v = this.stats.get(`${metric}:${q?.since ?? ""}`) ?? this.stats.get(metric);
          return v ? { ok: true, value: structuredClone(v) } : { ok: false, status: 404, error: `no ${metric} stats` };
        },
        listTaskRuns: async (taskId) => {
          const key = `task.runs:${taskId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const f = this.failing.get(key) ?? this.failing.get("task.runs");
          if (f) return { ok: false, status: f.status, error: f.error };
          return { ok: true, value: structuredClone(this.taskRuns.get(taskId) ?? []) };
        },
        getRunLog: async ({ source, runId }, q) => {
          const key = `run.log:${source}:${runId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const f = this.failing.get(key) ?? this.failing.get("run.log");
          if (f) return { ok: false, status: f.status, error: f.error };
          const entry = this.runLogs.get(`${source}:${runId}`);
          if (!entry) return { ok: false, status: 404, error: `run ${runId} not found` };
          if (typeof entry === "function") return structuredClone(entry(q));
          return { ok: true, value: structuredClone(entry) };
        },
        getRunMeta: async ({ source, runId }) => {
          const key = `run.meta:${source}:${runId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const f = this.failing.get(key) ?? this.failing.get("run.meta");
          if (f) return { ok: false, status: f.status, error: f.error };
          const m = this.runMetas.get(`${source}:${runId}`);
          return m ? { ok: true, value: structuredClone(m) } : { ok: false, status: 404, error: `run ${runId} not found` };
        },
        listPins: async () => (this.pins ? { ok: true, value: { pins: [...this.pins] } } : { ok: false, status: 404, error: "not found" }),
        addPin: async ({ item, size = "small" }) => {
          if (this.pinRefusal) return this.pinRefusal;
          this.pins = [...(this.pins ?? []), { item, size }];
          return { ok: true, value: { pins: this.pins } };
        },
        removePin: async (item) => {
          if (this.pinRefusal) return this.pinRefusal;
          this.pins = (this.pins ?? []).filter((p) => p.item !== item);
          return { ok: true, value: { pins: this.pins } };
        },
        listInbox: async (opts) => {
          if (opts?.archived) {
            const list = this.inboxArchived ?? (this.inbox ? { count: this.inbox.count, groups: [], next: null } : null);
            return list ? { ok: true, value: structuredClone(list) } : { ok: false, status: 404, error: "not found" };
          }
          return this.inbox ? { ok: true, value: structuredClone(this.inbox) } : { ok: false, status: 404, error: "not found" };
        },
        listInboxEvents: async (group, opts) => {
          const custom = this.inboxEventsByGroup.get(opts?.archived ? `archived:${group}` : group);
          const source = custom ?? (opts?.archived ? this.inboxArchived : this.inbox)?.groups.find((g) => g.group === group)?.events;
          if (!source) return { ok: false, status: 404, error: "not found" };
          const filtered = opts?.before !== undefined ? source.filter((e) => e.id < opts.before!) : source;
          const page = filtered.slice(0, 20);
          const next = filtered.length > 20 ? (page[page.length - 1]?.id ?? null) : null;
          return { ok: true, value: { group, events: structuredClone(page), next } };
        },
        readInbox: async (body) => {
          if (this.inboxReadError) return { ok: false, ...this.inboxReadError };
          if (!this.inbox) return { ok: false, status: 404, error: "not found" };
          let read = 0;
          const now = new Date().toISOString();
          for (const g of this.inbox.groups) {
            const match = "all" in body ? body.all : g.group === body.group;
            if (!match) continue;
            for (const e of g.events) {
              if (e.id <= body.upto && !e.read_at) {
                e.read_at = now;
                read++;
              }
            }
            const newestId = g.events[0]?.id ?? 0;
            g.new = newestId <= body.upto ? 0 : g.events.filter((e) => !e.read_at).length;
          }
          this.inbox.count = this.inbox.groups.filter((g) => g.new > 0).length;
          return { ok: true, value: { read } };
        },
        archiveInbox: async (body) => {
          if (this.inboxArchiveError) return { ok: false, ...this.inboxArchiveError };
          if (!this.inbox) return { ok: false, status: 404, error: "not found" };
          const idx = this.inbox.groups.findIndex((g) => g.group === body.group);
          if (idx < 0) return { ok: false, status: 404, error: "not found" };
          const g = this.inbox.groups[idx]!;
          const now = new Date().toISOString();
          const archivedEvents = g.events.filter((e) => e.id <= body.upto);
          const remainingEvents = g.events.filter((e) => e.id > body.upto);
          const readIds = archivedEvents.filter((e) => !e.read_at).map((e) => e.id);
          const archivedIds = archivedEvents.map((e) => e.id);
          if (remainingEvents.length === 0) {
            this.inbox.groups.splice(idx, 1);
          } else {
            g.events = remainingEvents;
            g.new = remainingEvents.filter((e) => !e.read_at).length;
          }
          this.inbox.count = this.inbox.groups.filter((x) => x.new > 0).length;
          const archList = this.inboxArchived ?? { count: this.inbox.count, groups: [], next: null };
          const archivedCopy = structuredClone({
            ...g,
            new: 0,
            events: archivedEvents.map((e) => ({ ...e, read_at: e.read_at ?? now, archived_at: now })),
          });
          archList.groups = [archivedCopy, ...archList.groups.filter((x) => x.group !== body.group)];
          archList.count = this.inbox.count;
          this.inboxArchived = archList;
          return { ok: true, value: { group: body.group, archived: archivedIds, read: readIds } };
        },
        unarchiveInbox: async (body) => {
          if (this.inboxUnarchiveError) return { ok: false, ...this.inboxUnarchiveError };
          if (!this.inbox) return { ok: false, status: 404, error: "not found" };
          const archList = this.inboxArchived;
          const idx = archList?.groups.findIndex((g) => g.group === body.group) ?? -1;
          if (!archList || idx < 0) return { ok: true, value: { unarchived: [] } };
          const g = archList.groups.splice(idx, 1)[0]!;
          const readSet = new Set(body.read ?? []);
          const restored = structuredClone({
            ...g,
            events: g.events.map((e) => ({ ...e, archived_at: null, ...(readSet.has(e.id) ? { read_at: null } : {}) })),
            new: readSet.size > 0 ? readSet.size : 0,
          });
          this.inbox.groups = [restored, ...this.inbox.groups.filter((x) => x.group !== body.group)];
          this.inbox.count = this.inbox.groups.filter((x) => x.new > 0).length;
          archList.count = this.inbox.count;
          return { ok: true, value: { unarchived: restored.events.map((e) => e.id) } };
        },
        unreadInbox: async (body) => {
          if (this.inboxUnreadError) return { ok: false, ...this.inboxUnreadError };
          if (!this.inbox) return { ok: false, status: 404, error: "not found" };
          const g = this.inbox.groups.find((x) => x.group === body.group);
          if (!g || !g.events[0]) return { ok: false, status: 404, error: "not found" };
          g.events[0].read_at = null;
          g.new = Math.max(1, g.new);
          this.inbox.count = this.inbox.groups.filter((x) => x.new > 0).length;
          return { ok: true, value: { unread: [g.events[0].id] } };
        },
        listTunnels: async () => {
          const key = "tunnels.list";
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          return { ok: true, value: structuredClone([...this.tunnels.values()]) };
        },
        getTunnel: async (tunnelId) => {
          const key = `tunnels.detail:${tunnelId}`;
          this.resourceReads.set(key, (this.resourceReads.get(key) ?? 0) + 1);
          const t = this.tunnels.get(tunnelId);
          return t ? { ok: true, value: structuredClone(t) } : { ok: false, status: 404, error: `Tunnel ${tunnelId} not found` };
        },
      },
      connected: true,
      principal: this.state.principal,
      coalesceMs: 0,
      topicPaceMs: 0,
    });
    this.hubBridge = new HubIpcBridge({ hub: this.hub, flushMs: 0 });
    this.hubSender = {
      id: 1,
      isDestroyed: () => false,
      send: (_ch, payload) => {
        for (const cb of this.hubPatchCbs) cb(payload as ViewPatch);
      },
      once: () => {},
      on: () => {},
    };
    if (seed) this.seed();
  }

  /** The first run: nothing saved, nothing active. */
  noProfiles() {
    this.setProfiles({ profiles: [], activation: { activeId: null, phase: "idle", server: "off", node: "off" } });
    return this;
  }

  /** What `pickFolder` answers. */
  folder: string | null = "/Users/me/Projects/site";
  /** The first run as Main starts it (main/profile/first-run.ts): "This Mac", in full chat, `setup` until its first chat opens. */
  startSetup() {
    return this.reply("startSetup", [], () => {
      const all = this.profiles.profiles;
      const p = all.find((x) => x.setup) ?? (all.length ? undefined : { ...localView("this-mac", "This Mac"), setup: true as const });
      if (!p) return { ok: true as const, value: null };
      if (!this.uiStates.has(p.id)) this.uiStates.set(p.id, structuredClone(FRESH_UI_STATE));
      this.setProfiles({ profiles: all.length ? all : [p] });
      this.activate(p.id, { server: "running", node: "running" });
      return { ok: true as const, value: null };
    });
  }
  finishSetup(id: string) {
    return this.reply("finishSetup", [id], () => {
      this.setProfiles({ profiles: this.profiles.profiles.map((p) => (p.id === id ? { ...p, setup: undefined } : p)) });
      return { ok: true as const, value: null };
    });
  }
  pickFolder() {
    return this.reply("pickFolder", [], () => ({ ok: true as const, value: { path: this.folder } }));
  }

  setProfiles(patch: Partial<ProfilesState>) {
    this.profiles = { ...this.profiles, ...patch };
    const s = structuredClone(this.profiles);
    for (const cb of this.profileCbs) cb(s);
  }

  private activate(id: string | null, patch: Partial<Activation> = {}) {
    const p = this.profiles.profiles.find((x) => x.id === id);
    this.hub.reset();
    this.setProfiles({
      activation: {
        activeId: id,
        phase: id ? "ready" : "idle",
        server: !p ? "off" : p.server.mode === "remote" ? "remote" : "external",
        node: p?.node.enabled ? "unmanaged" : "off",
        ...patch,
      },
    });
  }

  seed() {
    this.bots = [botOf("cos"), botOf("ops")];
    this.chats = [chatOf(1, ["owner", "bot:cos"]), chatOf(2, ["owner", "bot:ops"]), chatOf(3, ["bot:cos", "bot:ops"])];
    for (const c of this.chats) this.messages.set(c.id, []);
    this.refs.set("task:42", { ref: "task:42", kind: "task", id: "42", found: true, title: "Ship the chat refs", state: "in_progress", owner: "bot:cos", labels: ["desktop"] });
    this.say(1, "bot:cos", "Hello, I am **cos**. See task:42.", { refs: ["task:42"], buttons: [["Approve", "approve:42"], ["Later", "later:42"]] });
    this.say(3, "bot:cos", "ops, can you check the deploy?");
    this.say(3, "bot:ops", "On it.");
  }

  // ---- test controls ------------------------------------------------------

  setConn(patch: Partial<ConnState>) {
    this.state = { ...this.state, ...patch };
    this.hub.setPrincipal(this.state.principal);
    this.hub.setConnected(this.state.status === "connected" || this.state.status === "reconnecting");
    for (const cb of this.stateCbs) cb(this.state);
  }

  setSync(patch: Partial<import("../shared/ipc").SyncState>) {
    this.syncState = { ...this.syncState, ...patch };
    for (const cb of this.syncCbs) cb(this.syncState);
  }

  setWindowState(patch: Partial<WindowState>) {
    const fullscreen = patch.fullscreen ?? this.windowState.fullscreen;
    const trafficLightsInset = patch.trafficLightsInset ?? !fullscreen;
    this.windowState = { fullscreen, trafficLightsInset };
    for (const cb of this.windowStateCbs) cb({ ...this.windowState });
  }

  /** The chat socket is half-open: no event reaches the renderer. */
  deaf = false;

  emit(e: BridgeEvent) {
    if (this.deaf) return;
    if (
      e.type === "resync" ||
      e.type === "topics_changed" ||
      e.type === "message" ||
      e.type === "message_updated" ||
      e.type === "message_deleted" ||
      e.type === "chat_changed" ||
      e.type === "chat_removed" ||
      e.type === "thread_created" ||
      e.type === "read_cursor_updated" ||
      e.type === "context_state_changed"
    ) {
      this.hub.applyEvent(e as HubEvent);
    }
    for (const cb of this.eventCbs) cb(e);
  }

  release() {
    const h = this.held;
    this.held = [];
    h.forEach((x) => x.resolve());
  }

  /** A message from `sender`, delivered as a live event. */
  say(
    chat: number,
    sender: string,
    text: string,
    opts: { buttons?: [string, string][]; refs?: string[]; attachments?: Attachment[]; kind?: string; flags?: Record<string, unknown>; replyTo?: number } = {},
  ) {
    const m: ChatMessage = {
      id: ++this.next,
      chat_id: chat,
      sender,
      kind: opts.kind ?? "text",
      text,
      refs: opts.refs ?? [],
      attachments: opts.attachments ?? [],
      reply_to: opts.replyTo ?? null,
      edit_of: null,
      cause: null,
      hops: 0,
      flags: { ...(opts.buttons ? { buttons: opts.buttons } : {}), ...opts.flags },
      at: new Date(T0 + this.next * 1000).toISOString(),
      client: "test",
    };
    this.messages.get(chat)!.push(m);
    const c = this.chats.find((x) => x.id === chat)!;
    c.last_message = m.id;
    c.updated_at = m.at.replace(/\.\d{3}Z$/, "Z"); // the server's whole seconds
    const tag = c.kind === "thread" ? { parent_chat_id: c.parent_chat_id!, root_message_id: c.root_message_id! } : {};
    if (c.kind === "thread") {
      const root = this.messages.get(c.parent_chat_id!)!.find((x) => x.id === c.root_message_id);
      if (root) root.thread = { chat_id: c.id, reply_count: (root.thread?.reply_count ?? 0) + 1, last_at: m.at, unread: 0 };
    }
    this.emit({ type: "message", chat_id: chat, message: structuredClone(m), ...tag });
    return m;
  }

  /**
   * `axe form ask --channel chat` from `sender`: the node signs a form and
   * the chat gets one message with its card (`flags.form`). `expiresIn`
   * (ms, default 15 min) may be negative; `forge` breaks the signature.
   */
  async askForm(chat: number, sender: string, fields: Field[], o: { purpose?: string; expiresIn?: number; forge?: boolean; state?: string } = {}) {
    const node = await this.mockNode();
    const form = (this.formSeq++).toString(16).padStart(32, "0");
    const expiresAt = Date.now() + (o.expiresIn ?? 15 * 60_000);
    const expires = new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z");
    const purpose = o.purpose ?? "Deploy token";
    const link = await node.link(form, fields, { expiresAt, forge: o.forge, purpose, target: { kind: "task", task: 7 } });
    const state = o.state ?? "open";
    const m = this.say(chat, sender, `Sealed form: ${purpose} (${fields.length} field${fields.length === 1 ? "" : "s"}; open it in axe Desktop)`, {
      flags: { form: { id: form, link, purpose, expires, state } },
    });
    this.forms.set(form, { runtime: "", expires, expiresAt, card: { chat, message: m.id }, state });
    return { form, link, message: m };
  }
  /** The server moves a chat form to `state` (delivered, expired): its card follows, live. */
  setFormState(form: string, state: string) {
    const f = this.forms.get(form);
    if (!f?.card) return;
    f.state = state;
    const m = this.messages.get(f.card.chat)!.find((x) => x.id === f.card!.message)!;
    (m.flags as { form: { state: string } }).form.state = state;
    this.emit({ type: "message_updated", chat_id: f.card.chat, message: structuredClone(m) });
  }

  // ---- AxeApi -------------------------------------------------------------

  private async reply<T>(method: string, args: unknown[], fn: () => Result<T>): Promise<Result<T>> {
    this.calls.push({ method, args });
    if (this.holding.has(method)) await new Promise<void>((resolve) => this.held.push({ resolve }));
    const f = this.failing.get(method);
    if (f) return { ok: false, ...f };
    return fn();
  }

  private isMember(chat: Chat) {
    return chat.members.some((m) => m.principal === this.state.principal);
  }

  async getState() {
    return this.state;
  }
  onState(cb: (s: ConnState) => void) {
    this.stateCbs.add(cb);
    return () => void this.stateCbs.delete(cb);
  }
  async getSyncState() {
    return this.syncState;
  }
  onSyncState(cb: (s: import("../shared/ipc").SyncState) => void) {
    this.syncCbs.add(cb);
    return () => void this.syncCbs.delete(cb);
  }
  networkChanged() {}
  async getWindowState() {
    return { ...this.windowState };
  }
  onWindowState(cb: (s: WindowState) => void) {
    this.windowStateCbs.add(cb);
    return () => void this.windowStateCbs.delete(cb);
  }
  onChatEvent(cb: (e: BridgeEvent) => void) {
    this.eventCbs.add(cb);
    return () => void this.eventCbs.delete(cb);
  }
  async hubSubscribe(view: ViewSpec) {
    return this.hubBridge.subscribe(this.hubSender, view);
  }
  hubUnsubscribe(subId: string) {
    this.hubBridge.unsubscribe(this.hubSender.id, subId);
  }
  hubSetPaused(subId: string, paused: boolean) {
    this.hubBridge.setPaused(this.hubSender.id, subId, paused);
  }
  async getWorkspace(): Promise<unknown | null> {
    const id = this.profiles.activation.activeId ?? "none";
    if (this.workspaceStorageKey && typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(`${this.workspaceStorageKey}:${id}`);
        if (raw) return JSON.parse(raw);
      } catch {
        // Ignore storage errors.
      }
    }
    return this.workspaces.get(id) ?? null;
  }
  setWorkspace(state: unknown | null): void {
    const id = this.profiles.activation.activeId ?? "none";
    if (state === null) this.workspaces.delete(id);
    else this.workspaces.set(id, structuredClone(state));
    if (this.workspaceStorageKey && typeof localStorage !== "undefined") {
      try {
        if (state === null) localStorage.removeItem(`${this.workspaceStorageKey}:${id}`);
        else localStorage.setItem(`${this.workspaceStorageKey}:${id}`, JSON.stringify(state));
      } catch {
        // Ignore storage errors.
      }
    }
  }
  layouts = new Map<string, unknown>();
  async getLayouts(): Promise<unknown | null> {
    return structuredClone(this.layouts.get(this.profiles.activation.activeId ?? "none") ?? null);
  }
  async setLayouts(state: unknown): Promise<Result<null>> {
    this.layouts.set(this.profiles.activation.activeId ?? "none", structuredClone(state));
    return { ok: true, value: null };
  }
  async getUiState(): Promise<unknown | null> {
    return structuredClone(this.uiStates.get(this.profiles.activation.activeId ?? "none") ?? null);
  }
  setUiState(state: unknown | null): void {
    const id = this.profiles.activation.activeId ?? "none";
    if (state === null) this.uiStates.delete(id);
    else this.uiStates.set(id, structuredClone(state));
  }
  emitBrowserEvent(event: BrowserEvent): void {
    for (const cb of this.browserEventCbs) cb(event);
  }
  async browserMount(paneId: string, opts: BrowserMountOptions): Promise<Result<BrowserPaneState>> {
    this.calls.push({ method: "browserMount", args: [paneId, opts] });
    const profileId = this.profiles.activation.activeId ?? "default";
    const partition = browserPartitionForProfile(profileId);
    const url = opts.url ?? (opts.tunnelId ? `http://t-${opts.tunnelId}.${this.state.host || "axe.example.com"}/` : "");
    const isOverlay = Boolean(opts.overlay);
    if (isOverlay) this.browserOverlayIds.add(paneId);
    else this.browserOverlayIds.delete(paneId);
    const shown = (opts.visible ?? true) && (isOverlay || !this.browserOccluded);
    const st: BrowserPaneState = {
      paneId,
      url,
      title: opts.tunnelId ? `Tunnel ${opts.tunnelId}` : url,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: clampBrowserZoom(opts.zoomFactor ?? 1),
      partition,
      visible: shown,
      attached: shown,
      error: null,
      blocked: null,
    };
    this.browserViews.set(paneId, st);
    this.emitBrowserEvent({ type: "state", state: st });
    return { ok: true, value: st };
  }
  async browserNavigate(paneId: string, target: BrowserNavigateTarget): Promise<Result<BrowserPaneState>> {
    this.calls.push({ method: "browserNavigate", args: [paneId, target] });
    const cur = this.browserViews.get(paneId);
    if (!cur) return { ok: false, status: 404, error: `no browser view for ${paneId}` };
    if (target.url) {
      const checked = validateBrowserUrl(target.url);
      if (!checked.ok) {
        const next: BrowserPaneState = { ...cur, blocked: { kind: "scheme", url: target.url, reason: checked.reason, at: Date.now() } };
        this.browserViews.set(paneId, next);
        this.emitBrowserEvent({ type: "state", state: next });
        return { ok: false, status: 403, error: checked.reason };
      }
      const next: BrowserPaneState = { ...cur, url: checked.url, title: checked.url, canGoBack: true, error: null, blocked: null };
      this.browserViews.set(paneId, next);
      this.emitBrowserEvent({ type: "state", state: next });
      return { ok: true, value: next };
    }
    const url = `http://t-${target.tunnelId}.${this.state.host || "axe.example.com"}/`;
    const next: BrowserPaneState = { ...cur, url, title: `Tunnel ${target.tunnelId}`, error: null, blocked: null };
    this.browserViews.set(paneId, next);
    this.emitBrowserEvent({ type: "state", state: next });
    return { ok: true, value: next };
  }
  async browserAction(paneId: string, action: BrowserNavAction): Promise<Result<BrowserPaneState>> {
    this.calls.push({ method: "browserAction", args: [paneId, action] });
    const cur = this.browserViews.get(paneId);
    if (!cur) return { ok: false, status: 404, error: `no browser view for ${paneId}` };
    this.emitBrowserEvent({ type: "state", state: cur });
    return { ok: true, value: cur };
  }
  foundCbs = new Set<(event: FoundInView) => void>();
  async findInView(paneId: string, req: FindInView | null, focus?: boolean): Promise<Result<null>> {
    this.calls.push({ method: "findInView", args: [paneId, req, focus] });
    return { ok: true, value: null };
  }
  onFoundInView(cb: (event: FoundInView) => void): () => void {
    this.foundCbs.add(cb);
    return () => void this.foundCbs.delete(cb);
  }
  browserSetBounds(paneId: string, bounds: BrowserBounds, visible: boolean): void {
    this.calls.push({ method: "browserSetBounds", args: [paneId, bounds, visible] });
    const cur = this.browserViews.get(paneId);
    if (!cur) return;
    const isOverlay = this.browserOverlayIds.has(paneId);
    const show = visible && (isOverlay || !this.browserOccluded) && bounds.width > 0 && bounds.height > 0;
    const next: BrowserPaneState = { ...cur, visible: show, attached: show };
    this.browserViews.set(paneId, next);
  }
  async browserSetZoom(paneId: string, zoomFactor: number): Promise<Result<BrowserPaneState>> {
    this.calls.push({ method: "browserSetZoom", args: [paneId, zoomFactor] });
    const cur = this.browserViews.get(paneId);
    if (!cur) return { ok: false, status: 404, error: `no browser view for ${paneId}` };
    const next: BrowserPaneState = { ...cur, zoomFactor: clampBrowserZoom(zoomFactor) };
    this.browserViews.set(paneId, next);
    this.emitBrowserEvent({ type: "state", state: next });
    return { ok: true, value: next };
  }
  browserDestroy(paneId: string): void {
    this.calls.push({ method: "browserDestroy", args: [paneId] });
    this.browserViews.delete(paneId);
    this.browserOverlayIds.delete(paneId);
    this.emitBrowserEvent({ type: "destroyed", paneId });
  }
  browserSetOccluded(occluded: boolean): void {
    this.calls.push({ method: "browserSetOccluded", args: [occluded] });
    this.browserOccluded = occluded;
    for (const [id, cur] of this.browserViews) {
      if (this.browserOverlayIds.has(id)) continue;
      const next: BrowserPaneState = { ...cur, attached: !occluded && cur.visible, visible: !occluded && cur.visible };
      this.browserViews.set(id, next);
    }
  }
  onAppKey(cb: (ev: AppKeyEvent) => void): () => void {
    this.appKeyCbs.add(cb);
    return () => void this.appKeyCbs.delete(cb);
  }
  /** Main forwarding an app chord pressed in a focused child view (task 4282). */
  emitAppKey(ev: AppKeyEvent): void {
    for (const cb of this.appKeyCbs) cb(ev);
  }
  onBrowserEvent(cb: (event: BrowserEvent) => void): () => void {
    this.browserEventCbs.add(cb);
    return () => void this.browserEventCbs.delete(cb);
  }
  hubTouch(scope: TouchScope, opts?: { force?: boolean }) {
    this.hubBridge.touch(scope, opts);
  }
  hubAction<A extends HubAction>(action: A) {
    return this.hubBridge.action(action);
  }
  async hubResync(subId: string) {
    return this.hubBridge.resync(this.hubSender.id, subId);
  }
  onHubPatch(cb: (patch: ViewPatch) => void) {
    this.hubPatchCbs.add(cb);
    return () => void this.hubPatchCbs.delete(cb);
  }
  retry() {
    return this.reply("retry", [], () => ({ ok: true as const, value: null }));
  }
  listChats() {
    return this.reply("listChats", [], () => ({ ok: true as const, value: structuredClone(this.chats) }));
  }
  /** As the server's page (`messaging::page`): unarchived chats, the ones
   * the principal is a member of first, then read-only ones, each by
   * `updated_at` then id, newest first, whose title, bot member or parent
   * title contains `q`; `next` is `<id>@<updated_at>` of the page's last
   * (`@ro` after it in the read-only rank). */
  /** Synthetic searchable resources for `@` mention unit & browser lab tests. */
  searchCatalog: import("../shared/api-types").SearchItem[] = [
    { ref: "bot:cos", kind: "bot", id: "cos", title: "cos", subtitle: "active", path_or_id: "cos", owner: "bot:cos", archived: false, updated_at: "2026-12-18T00:00:00Z" },
    { ref: "bot:ops", kind: "bot", id: "ops", title: "ops", subtitle: "active", path_or_id: "ops", owner: "bot:ops", archived: false, updated_at: "2026-12-18T00:00:00Z" },
    { ref: "task:412", kind: "task", id: "412", title: "Automated deployment pipeline", subtitle: "#412 · in_progress", path_or_id: "412", owner: "bot:cos", archived: false, updated_at: "2026-12-18T00:05:00Z" },
    { ref: "task:419", kind: "task", id: "419", title: "系統設計文件 v2", subtitle: "#419 · pending", path_or_id: "419", owner: "bot:cos", archived: false, updated_at: "2026-12-18T00:04:00Z" },
    { ref: "doc:guides/deployment.md", kind: "doc", id: "guides/deployment.md", title: "Deployment Guide", subtitle: "guides/deployment.md", path_or_id: "guides/deployment.md", owner: "", archived: false, updated_at: "2026-12-18T00:03:00Z" },
    { ref: "doc:specs/cjk-design.md", kind: "doc", id: "specs/cjk-design.md", title: "系統設計文件總覽", subtitle: "specs/cjk-design.md", path_or_id: "specs/cjk-design.md", owner: "", archived: false, updated_at: "2026-12-18T00:02:00Z" },
    { ref: "blob:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", kind: "blob", id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", title: "quarterly-設計文件.pdf", subtitle: "application/pdf · 24 KB", path_or_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", owner: "", archived: false, updated_at: "2026-12-18T00:01:00Z" },
  ];
  deniedSearchKinds = new Set<import("../shared/api-types").SearchKind>();

  searchResources(q: import("../shared/api-types").SearchQuery) {
    return this.reply("searchResources", [q], (): Result<import("../shared/api-types").SearchResponse> => {
      const needle = (q.q ?? "").normalize("NFKC").toLowerCase().trim();
      const kinds = q.kinds && q.kinds.length > 0 ? q.kinds : (["bot", "task", "doc", "blob"] as const);
      const singleKind = kinds.length === 1;
      const limit = q.limit ?? (singleKind ? 15 : 5);
      const offset = q.cursor && /^\d+$/.test(q.cursor) ? Number(q.cursor) : 0;
      const items: import("../shared/api-types").SearchItem[] = [];
      const facets: Record<string, import("../shared/api-types").SearchFacet> = {};
      let topNextCursor: string | null = null;
      for (const k of kinds) {
        if (this.deniedSearchKinds.has(k)) {
          facets[k] = { status: "denied", has_more: false, next_cursor: null, hint: null };
          continue;
        }
        const matches = this.searchCatalog.filter((it) => {
          if (it.kind !== k) return false;
          if (!needle) return true;
          const hay = `${it.title} ${it.path_or_id} ${it.subtitle}`.normalize("NFKC").toLowerCase();
          return needle.length === 1
            ? it.title.normalize("NFKC").toLowerCase().startsWith(needle) || it.id.startsWith(needle)
            : hay.includes(needle);
        });
        const page = matches.slice(offset, offset + limit);
        const hasMore = offset + limit < matches.length;
        const nextCursor = hasMore ? String(offset + limit) : null;
        if (singleKind) topNextCursor = nextCursor;
        items.push(...page);
        facets[k] = {
          status: "ok",
          has_more: hasMore,
          next_cursor: nextCursor,
          hint: needle.length === 1 && page.length === 0 ? "Keep typing for substring matches" : null,
        };
      }
      return { ok: true, value: { q: q.q ?? "", items, facets, next_cursor: topNextCursor } };
    });
  }

  pageChats(q: ChatQuery) {
    return this.reply("pageChats", [q], (): Result<ChatPage> => {
      const term = (q.q ?? "").trim().toLowerCase();
      const has = (c: Chat | undefined) =>
        !!c && (c.title.toLowerCase().includes(term) || c.members.some((m) => m.principal.startsWith("bot:") && m.principal.slice(4).toLowerCase().includes(term)));
      // Descending: a writable chat (1) before a read-only one (0).
      const key = (c: Chat) => `${this.isMember(c) ? 1 : 0}|${c.updated_at}#${String(c.id).padStart(12, "0")}`;
      const [id, at, ro] = q.cursor ? q.cursor.split("@") : [];
      const after = q.cursor ? `${ro ? 0 : 1}|${at}#${id.padStart(12, "0")}` : null;
      const all = this.chats
        .filter((c) => q.archived || !c.archived_at)
        .filter((c) => !q.kind || c.kind === q.kind)
        .filter((c) => q.parent_chat_id === undefined || c.parent_chat_id === q.parent_chat_id)
        .filter((c) => !term || has(c) || (c.kind === "thread" && this.chats.find((p) => p.id === c.parent_chat_id)?.title.toLowerCase().includes(term)))
        .sort((a, b) => (key(a) < key(b) ? 1 : -1))
        .filter((c) => after === null || key(c) < after);
      const limit = q.limit ?? 50;
      const page = all.slice(0, limit);
      const last = page[page.length - 1];
      const next = all.length > limit && last ? `${last.id}@${last.updated_at}${this.isMember(last) ? "" : "@ro"}` : null;
      return { ok: true, value: { chats: structuredClone(page), next } };
    });
  }
  /** Idempotent, as the server's: the owner's direct chat with the bot, opened on first use. */
  pairChat(bot: string) {
    return this.reply("pairChat", [bot], () => {
      const name = bot.replace(/^bot:/, "");
      let c = this.chats.find((x) => x.kind === "direct" && x.members.some((m) => m.principal === `bot:${name}`) && this.isMember(x));
      if (!c) {
        if (!this.bots.some((b) => b.name === name)) return { ok: false as const, status: 404, error: `bot ${name} not found` };
        c = chatOf(Math.max(0, ...this.chats.map((x) => x.id)) + 1, [this.state.principal, `bot:${name}`]);
        this.chats.push(c);
        this.messages.set(c.id, []);
      }
      return { ok: true as const, value: structuredClone(c) };
    });
  }
  listBots() {
    return this.reply("listBots", [], () => ({ ok: true as const, value: structuredClone(this.bots) }));
  }
  /** As the server's `POST /api/bots`: a taken name, no node online or an
   * unknown runtime is refused (with `nameTakenStatus`: today's server
   * answers 400 for a taken name), else the bot is placed on the node. */
  createBot(bot: NewBot) {
    return this.reply("createBot", [bot], (): Result<BotSummary> => {
      if (this.bots.some((b) => b.name === bot.name)) return { ok: false, status: this.nameTakenStatus, error: `bot ${bot.name} already exists` };
      if (!this.nodes.some((n) => n.connected))
        return {
          ok: false,
          status: 400,
          error: `bot ${bot.name}: unknown runtime "${bot.agent}": no node has reported its runtimes since the server started, so only [agents.*] entries can be checked; start the node and retry`,
        };
      if (bot.node === undefined && this.nodes.length > 1)
        return {
          ok: false,
          status: 400,
          error: `this server has ${this.nodes.length} nodes (${this.nodes.map((n) => n.name).join(", ")}): name the one the bot lives on with --node ID (\`"node"\` on POST /api/bots)`,
        };
      if (!this.runtimes.some((r) => r.name === bot.agent)) return { ok: false, status: 400, error: `bot ${bot.name}: unknown runtime "${bot.agent}"` };
      const made = botOf(bot.name, { agent: bot.agent });
      this.bots.push(made);
      this.created.push(structuredClone(bot));
      return { ok: true, value: structuredClone(made) };
    });
  }
  /** As the server's: refused while the bot runs, or for a taken name; its chats follow. */
  renameBot(bot: string, to: string) {
    return this.reply("renameBot", [bot, to], (): Result<BotSummary> => {
      const b = this.bots.find((x) => x.name === bot);
      if (!b) return { ok: false, status: 404, error: `bot ${bot} not found` };
      if (b.live_run !== null) return { ok: false, status: 400, error: `bot ${bot} is running (run #${b.live_run}): stop it or wait for the run to end, then rename` };
      if (this.bots.some((x) => x.name === to)) return { ok: false, status: 400, error: `bot ${to} already exists; pick another name` };
      b.name = to;
      for (const c of this.chats) for (const m of c.members) if (m.principal === `bot:${bot}`) m.principal = `bot:${to}`;
      return { ok: true, value: structuredClone(b) };
    });
  }
  // ---- onboarding: nodes, runtimes, logins ---------------------------------

  /** The node's key (made on first use). */
  mockNode() {
    this.node ??= MockNode.create();
    return this.node;
  }
  listNodes() {
    return this.reply("listNodes", [], () => ({ ok: true as const, value: structuredClone(this.nodes) }));
  }
  getRuntimes() {
    return this.reply("getRuntimes", [], (): Result<RuntimesView> => {
      const clis: RuntimesView["clis"] = {};
      for (const h of this.installing) clis[h] = { state: "installing", error: null, ...(this.installPercent.has(h) && { percent: this.installPercent.get(h) }) };
      for (const [h, error] of this.installErrors) clis[h] = { state: "missing", error };
      return {
        ok: true as const,
        value: { runtimes: structuredClone(this.runtimes), harnesses: HARNESSES.map(({ harness, display }) => ({ harness, display })), not_installed: [...this.notInstalled], clis, failed_logins: this.oldNode ? {} : Object.fromEntries(this.failedLogins), ...structuredClone(this.runtimesExtra), ...(this.runtimesExtra.clis ? { clis: { ...this.runtimesExtra.clis, ...clis } } : {}) },
      };
    });
  }
  /** What of a bot only its own page reads: its texts, labels, repos and Telegram. */
  botDetails = new Map<string, Partial<BotDetail> & { telegram?: Partial<BotChannel> | null }>();
  detailOf(name: string) {
    const had = this.botDetails.get(name);
    if (had) return had;
    const d = {};
    this.botDetails.set(name, d);
    return d as NonNullable<typeof had>;
  }
  getBot(name: string) {
    return this.reply("getBot", [name], (): Result<BotView> => {
      const b = this.bots.find((x) => x.name === name);
      if (!b) return { ok: false, status: 404, error: `no bot ${name}` };
      const { telegram, ...own } = this.detailOf(name);
      const channel = telegram && { id: 1, bot: name, kind: "telegram", username: "axe_demo_bot", state: "active", ops: false, options: { thinking_activity: true }, chats: [], owner_paired: true, has_token: true, last_error: null, ...telegram };
      return { ok: true, value: structuredClone({ bot: { identity: "", conduct: "", nudge_after_seconds: 600, labels: [], repos: null, ...b, ...own } as unknown as BotDetail, channels: channel ? [channel as unknown as BotChannel] : [] }) };
    });
  }
  /** The writes of Settings → Bots and the side panel's menu; null: not one of them. */
  private manageBot(a: ManageAction): Result<unknown> | null {
    if (a.type === "resetTelegramOwner") return { ok: true, value: { removed: true } };
    if (!("bot" in a)) return null;
    const b = this.bots.find((x) => x.name === a.bot);
    if (!b) return { ok: false, status: 404, error: `no bot ${a.bot}` };
    const d = this.detailOf(a.bot);
    const ok = (value: unknown = null): Result<unknown> => ({ ok: true, value });
    const link = () => ({ pair_url: "https://t.me/axe_demo_bot?start=example", expires_at: new Date(Date.now() + 600_000).toISOString() });
    switch (a.type) {
      case "pauseBot":
        Object.assign(b, { state: "paused", live_run: null });
        return ok();
      case "resumeBot":
        b.state = "active";
        return ok();
      case "stopBot":
        if (b.live_run === null) return { ok: false, status: 400, error: `bot ${a.bot} has no live run` };
        b.live_run = null;
        return ok();
      case "resetBot":
        if (b.live_run !== null) return { ok: false, status: 400, error: `bot ${a.bot} has a live run` };
        return ok();
      case "archiveBot": {
        const owns = [...this.tasks.values()].filter((t) => t.owner === `bot:${a.bot}` && t.state !== "done");
        if (owns.length > 0 && !a.transferTo) return { ok: false, status: 400, error: `cannot archive bot:${a.bot}: owns task #${owns[0]!.id}; pass --transfer-to bot:<other>` };
        for (const t of owns) t.owner = `bot:${a.transferTo}`;
        Object.assign(b, { archived: true, archived_at: new Date().toISOString(), state: "paused", live_run: null });
        return ok({ bot: a.bot, state: "paused", wakes: 0, schedules: [], services: [] });
      }
      case "unarchiveBot":
        Object.assign(b, { archived: false, state: "active" });
        delete b.archived_at;
        return ok({ bot: a.bot, state: "active", wakes: 0, schedules: [], services: [] });
      case "connectTelegram":
        d.telegram = { state: "pairing", owner_paired: false };
        return ok(link());
      case "pairTelegram":
        return ok(link());
      case "editTelegram": {
        const { enabled, ops, options, new_bot } = a.edit;
        d.telegram = { ...d.telegram, ...(enabled === undefined ? {} : { state: enabled ? "active" : "disabled" }), ...(ops === undefined ? {} : { ops }), ...(options ? { options } : {}), ...(new_bot ? { state: "pairing" } : {}) };
        return ok(new_bot ? link() : {});
      }
      case "disconnectTelegram":
        d.telegram = null;
        return ok();
      case "editBot": {
        const e = a.edit;
        const text = { ...(e.identity === undefined ? {} : { identity: e.identity }), ...(e.conduct === undefined ? {} : { conduct: e.conduct }), ...(e.repos ? { repos: e.repos } : {}) };
        Object.assign(d, text);
        if (e.add_labels || e.remove_labels) d.labels = [...(d.labels ?? []), ...(e.add_labels ?? [])].filter((l) => !e.remove_labels?.includes(l));
        if (e.backup !== undefined) d.backup = e.backup === "none" ? undefined : e.backup;
        if (e.nudge_after) d.nudge_after_seconds = parseInt(e.nudge_after);
        if (e.node || e.allow_nodes || e.disallow_nodes) b.allowed_nodes = [...(e.node ? [`node:${e.node}`] : (b.allowed_nodes ?? [])), ...(e.allow_nodes ?? []).map((n) => `node:${n}`)].filter((n) => !e.disallow_nodes?.includes(n.slice(5)));
        return e.agent === undefined ? ok(b) : null;
      }
      default:
        return null;
    }
  }
  /** A write of the Routing page, on this mock's rules. */
  private manageRules(a: ManageAction): Result<unknown> | null {
    if (a.type === "addRule") {
      const rule: Rule = { ...a.rule, priority: a.rule.priority ?? 0, id: Math.max(0, ...this.rules.map((r) => r.id)) + 1, created_at: new Date().toISOString() };
      this.rules = [...this.rules, rule];
      return { ok: true, value: rule };
    }
    if (a.type !== "removeRule") return null;
    if (!this.rules.some((r) => r.id === a.id)) return { ok: false, status: 404, error: `rule ${a.id} not found` };
    this.rules = this.rules.filter((r) => r.id !== a.id);
    return { ok: true, value: null };
  }
  /** A write of the Nodes page, on this mock's nodes. */
  private manageNode(a: ManageAction): Result<unknown> | null {
    if (a.type === "createJoinCode") return { ok: true, value: { code: "JOIN-7Q2X-M4KD", expires_at: Math.floor(Date.now() / 1000) + 600, name: a.name ?? null, server: this.publicAddress, command: `axe node join ${this.publicAddress ?? "<server>"} JOIN-7Q2X-M4KD` } };
    if (!("node" in a) || !/Node(Key)?$/.test(a.type)) return null;
    const n = this.nodes.find((x) => x.name === a.node);
    if (!n) return { ok: false, status: 404, error: `no node ${a.node}` };
    const d = this.nodeDetails.get(n.name) ?? nodeDetail(n.name);
    this.nodeDetails.set(n.name, d);
    const ok = (value: unknown = structuredClone({ ...d, state: n.state, connected: n.connected })) => ({ ok: true as const, value });
    switch (a.type) {
      case "drainNode":
        n.state = "draining";
        d.stop_services = a.stopServices === true;
        return ok();
      case "undrainNode":
        n.state = "active";
        d.stop_services = false;
        return ok();
      case "labelNode":
        d.labels = [...d.labels.filter((l) => !a.remove.includes(l) && !a.add.some((x) => x.split("=")[0] === l.split("=")[0])), ...a.add];
        return ok();
      case "rotateNodeKey":
        return ok({ node: n.name, token: 9, secret: "axe-node-EXAMPLE-SECRET", old_tokens: [4], grace_seconds: a.graceSeconds ?? 3600, server: "https://axe.example.com" });
      case "reconcileNode":
        if (n.connected) return { ok: false, status: 409, error: `node ${n.name} is live` };
        Object.assign(d, { live_runs: 0, live_bot_runs: 0 });
        return ok();
      case "removeNode": {
        const only = this.bots.filter((b) => (b.allowed_nodes ?? []).length > 0 && b.allowed_nodes!.every((x) => x === `node:${n.name}`)).map((b) => b.name);
        if (only.length > 0 && !a.force) return { ok: false, status: 409, error: `node ${n.name} is the only node of ${only.join(", ")}` };
        this.nodes = this.nodes.filter((x) => x !== n);
        this.removedNodes.push(n.name);
        return ok({ closed_forms: [], name: n.name, revoked_keys: [4], closed_tunnels: 0, paused_bots: only, unbound_bots: only, reconciled: false });
      }
      case "migrateNode": {
        const moving = this.bots.filter((b) => !b.archived && b.allowed_nodes?.[0] === `node:${n.name}`);
        const bots = moving.map((b) => {
          const held = this.services.filter((s) => s.bot === b.name && s.may_still_run === n.name).map((s) => s.name);
          const problems = [...(b.live_run !== null && !a.stop ? [`live run ${b.live_run}`] : []), ...(held.length > 0 && !a.oldNodeStopped ? [`node ${n.name} is not connected and may still run ${held.join(", ")}`] : [])];
          return { bot: b.name, ok: problems.length === 0, live_run: b.live_run, problems, ...(held.length > 0 ? { may_still_run: held } : {}) };
        });
        if (!a.dryRun) {
          if (bots.some((b) => !b.ok)) return { ok: false, status: 409, error: "no bot was moved" };
          for (const b of moving) b.allowed_nodes = [`node:${a.to}`];
        }
        return ok({ from: n.name, to: a.to, dry_run: a.dryRun === true, bots, moved: a.dryRun ? [] : bots.map((b) => b.bot) });
      }
      default:
        return null;
    }
  }
  /** A write of the management screens, on this mock's bots and runtimes. */
  manage(a: ManageAction) {
    return this.reply(a.type, [a], (): Result<unknown> => {
      if (this.missingRoutes.has(a.type)) return { ok: false, status: 404, error: `no route for POST /api/${a.type}` };
      const done = this.manageBot(a) ?? this.manageRules(a) ?? this.manageNode(a);
      if (done) return done;
      if (a.type === "editBot") {
        const b = this.bots.find((x) => x.name === a.bot);
        if (!b) return { ok: false, status: 404, error: `no bot ${a.bot}` };
        if (b.live_run !== null) return { ok: false, status: 409, error: `bot ${a.bot} has a live run (${b.live_run}); stop it or wait before switching its runtime` };
        b.agent = a.edit.agent ?? b.agent;
        for (const r of this.runtimes) {
          const on = this.bots.filter((x) => x.agent === r.name).map((x) => x.name);
          r.uses = [...(on.length > 0 ? [`primary of ${on.join(", ")}`] : []), ...(r.uses ?? []).filter((u) => !u.startsWith("primary of "))];
        }
        return { ok: true, value: b };
      }
      if (!("name" in a) || !/Runtime$/.test(a.type)) return { ok: false, status: 501, error: `${a.type}: not in this mock` };
      const r = this.runtimes.find((x) => x.name === a.name);
      if (!r) return { ok: false, status: 400, error: `no runtime ${a.name} on this node` };
      switch (a.type) {
        case "retryRuntime":
          Object.assign(r, { state: "ok", healthy: true, until: null, quota: null });
          return { ok: true, value: { note: "cleared", woken: [] } };
        case "nameRuntime":
          if (a.displayName) r.display_name = a.displayName;
          else delete r.display_name;
          return { ok: true, value: null };
        case "removeRuntime":
        case "cancelAddRuntime":
          if (r.in_use > 0) return { ok: false, status: 409, error: `runtime ${a.name} has ${r.in_use} live runs` };
          this.runtimes = this.runtimes.filter((x) => x !== r);
          return { ok: true, value: { note: "removed" } };
        default:
          return { ok: true, value: null };
      }
    });
  }
  /** With several nodes connected, the refusal of a change that names none, in the server's words. */
  private unnamed(node: string | undefined): { ok: false; status: number; error: string } | null {
    this.named.push(node);
    const ids = this.nodes.filter((n) => n.connected).map((n) => n.name);
    if (node !== undefined || ids.length < 2) return null;
    return { ok: false, status: 400, error: `${ids.length} nodes are connected (${ids.join(", ")}): name the node this changes with --node ID (\`?node=\` on the API)` };
  }
  addRuntime(harness: string) {
    return this.reply("addRuntime", [harness], (): Result<{ runtime: string }> => {
      if (!HARNESSES.some((h) => h.harness === harness)) return { ok: false, status: 400, error: `unknown harness ${harness}` };
      if (this.notInstalled.has(harness)) return { ok: false, status: 400, error: `${harness}: its CLI is not installed` };
      let n = 1;
      const prefix = harness === "claude-code" ? "claude" : harness;
      while (this.runtimes.some((r) => r.name === `${prefix}-${n}`)) n++;
      this.runtimes.push(runtimeOf(harness, `${prefix}-${n}`, false));
      this.failedLogins.delete(`${prefix}-${n}`);
      return { ok: true, value: { runtime: `${prefix}-${n}` } };
    });
  }
  installRuntime(target: string) {
    return this.reply("installRuntime", [target], (): Result<null> => {
      this.installErrors.delete(target);
      if (this.notInstalled.has(target)) this.installing.add(target);
      return { ok: true, value: null };
    });
  }
  /** The node finished installing `harness`'s CLI (or failed with `error`). */
  finishInstall(harness: string, error?: string) {
    this.installPercent.delete(harness);
    this.installing.delete(harness);
    if (error) this.installErrors.set(harness, error);
    else this.notInstalled.delete(harness);
  }
  async loginRuntime(name: string, how: { method: string; provider?: string }) {
    const node = await this.mockNode();
    const r = this.runtimes.find((x) => x.name === name);
    const h = r && HARNESSES.find((x) => x.harness === r.harness);
    const form = (this.formSeq++).toString(16).padStart(32, "0");
    // A refused login (no such runtime) leaves the armed fault for the next.
    const shape = r ? this.nextForm : "ok";
    if (r) this.nextForm = "ok";
    let fields: Field[] | null = null;
    let device: WebLogin["device"] = null;
    if (h && how.method === "device") {
      device = { url: h.device.url, code: h.device.code, output: `Open ${h.device.url}` };
      if (!h.device.code) fields = [{ name: "secret", label: "code from the sign-in page", type: "secret", required: true }];
    } else if (h) {
      const m = h.methods.find((x) => x.method === how.method);
      const p = h.providers.find((x) => x.id === how.provider);
      const label = p ? `${p.label} API key` : (m?.label ?? "API key");
      fields = [{ name: "secret", label, type: "secret", required: true, ...(m?.check ? { check: { ...m.check, chars: "nospace" as const } } : {}) }];
      if (p?.custom) fields.push({ name: "base_url", label: "Base URL (https://…)", type: "text", required: true, max: 512 });
    }
    const expiresAt = shape === "expired" ? Date.now() - 60_000 : Date.now() + 20 * 60_000;
    const link = fields ? await node.link(form, fields, { expiresAt, forge: shape === "forged", purpose: `Log in runtime ${name}` }) : null;
    return this.reply("loginRuntime", [name, how], (): Result<WebLogin> => {
      // As the server words it (a 400): the node's report lacks the runtime.
      if (!r || !h) return { ok: false, status: 400, error: `the node reports no runtime ${name}` };
      if (!(how.method === "device" ? h.device.url : true)) return { ok: false, status: 400, error: `${name} has no device login` };
      if (link) {
        const expires = new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z");
        this.forms.set(form, { runtime: name, expires, expiresAt });
      }
      return { ok: true, value: { runtime: name, form: link ? { form, link } : null, device } };
    });
  }
  async submitForm(form: string, sealed: string) {
    this.sealedSent.push(sealed);
    const f = this.forms.get(form);
    let opened: Record<string, unknown> | null = null;
    if (f) opened = await (await this.mockNode()).open(sealed, { form, expires: f.expires }).catch(() => null);
    return this.reply("submitForm", [form], (): Result<FormSubmitted> => {
      if (!f) return { ok: false, status: 404, error: `no form ${form}` };
      if (Date.now() > f.expiresAt) return { ok: false, status: 409, error: `form ${form} expired` };
      if (!opened) return { ok: false, status: 409, error: "the node could not open the sealed reply" };
      this.submitted.push({ form, runtime: f.runtime, values: opened });
      if (f.card) {
        if (f.state !== "open") return { ok: false, status: 409, error: f.state === "delivered" ? "this form was already used" : "this form expired" };
        this.setFormState(form, "delivered");
        return { ok: true, value: { state: "delivered", error: null } };
      }
      this.forms.delete(form);
      this.settleLogin(f.runtime, !this.probeFails);
      this.probeFails = false;
      return { ok: true, value: { state: "submitted", error: null } };
    });
  }
  getPlacement(of: PlacementOf) {
    return this.reply("getPlacement", [of], (): Result<unknown> => ({
      ok: true,
      value: this.placements.get("task" in of ? `task:${of.task}` : `bot:${of.bot}${of.channel ? `:${of.channel}` : ""}`) ?? { layers: {} },
    }));
  }
  getForm(form: string) {
    return this.reply("getForm", [form], (): Result<FormState> => {
      const f = this.forms.get(form);
      if (!f) return { ok: true, value: null };
      const state = f.state ?? (Date.now() > f.expiresAt ? "expired" : "open");
      return { ok: true, value: { state, error: null } };
    });
  }
  /** The node's login check of `name` passed (or failed): what the next read shows. */
  settleLogin(name: string, ok: boolean) {
    const r = this.runtimes.find((x) => x.name === name);
    if (!r) return;
    if (ok) Object.assign(r, { state: "ok", healthy: true, pending: false, never_logged_in: false, last_failure: null });
    else {
      // Node timestamps are seconds; keep each failure distinct in a fast test.
      this.failedLogins.set(name, { message: "invalid credentials", at: (this.failedAt = Math.max(Math.ceil(Date.now() / 1000), this.failedAt + 1)) });
      // A first login that fails takes the runtime Add made with it.
      if (r.never_logged_in) this.runtimes = this.runtimes.filter((x) => x !== r);
      else Object.assign(r, { state: "needs_login", healthy: false });
    }
  }
  listMessages(chatId: number, q: { after?: number; before?: number; limit?: number }) {
    return this.reply("listMessages", [chatId, q], () => {
      const list = this.messages.get(chatId);
      if (!list) return { ok: false as const, status: 404, error: `chat ${chatId} not found` };
      // As the server's `read`: after `after`, else the newest `limit` (before `before`).
      const got = list.filter((m) => (q.after === undefined || m.id > q.after) && (q.before === undefined || m.id < q.before));
      const cut = q.limit === undefined ? got : q.after === undefined ? got.slice(-q.limit) : got.slice(0, q.limit);
      return { ok: true as const, value: structuredClone(cut) };
    });
  }
  /** Messages one `findMessages` page reads (the server: 20,000). */
  findScan = 20_000;
  /** As the server's `find`, for messages without Markdown. */
  findMessages(chatId: number, { q, before }: { q: string; before?: number }) {
    return this.reply("findMessages", [chatId, { q, before }], () => {
      const list = this.messages.get(chatId);
      if (!list) return { ok: false as const, status: 404, error: `chat ${chatId} not found` };
      const rest = list.filter((m) => before === undefined || m.id < before).reverse();
      const read = rest.slice(0, this.findScan);
      const matches = read.map((m) => ({ id: m.id, count: m.text.toLowerCase().split(q.toLowerCase()).length - 1 })).filter((m) => m.count > 0);
      return { ok: true as const, value: { matches, next: rest.length > read.length ? read[read.length - 1].id : null } };
    });
  }
  sendMessage(m: { chatId: number; text: string; attachments: Attachment[]; idempotencyKey: string; replyTo?: number }) {
    return this.reply("sendMessage", [m], () => {
      const c = this.chats.find((x) => x.id === m.chatId);
      if (!c) return { ok: false as const, status: 404, error: "not found" };
      if (!this.isMember(c)) return { ok: false as const, status: 403, error: `${this.state.principal} is not a member of chat ${c.id}` };
      if (c.archived_at) return { ok: false as const, status: 400, error: `chat ${c.id} is archived: unarchive it to post` };
      const k = `${m.chatId}:${m.idempotencyKey}`;
      const prior = this.keys.get(k);
      if (prior !== undefined) return { ok: true as const, value: structuredClone(this.messages.get(m.chatId)!.find((x) => x.id === prior)!) };
      // The server: a reply quotes a message of the same chat (messaging.rs `post`).
      if (m.replyTo !== undefined && !this.messages.get(m.chatId)!.some((x) => x.id === m.replyTo))
        return { ok: false as const, status: 404, error: `message ${m.replyTo} of chat ${m.chatId} not found` };
      const msg = this.say(m.chatId, this.state.principal, m.text, { attachments: m.attachments, replyTo: m.replyTo });
      this.keys.set(k, msg.id);
      return { ok: true as const, value: structuredClone(msg) };
    });
  }
  editMessage(chatId: number, msgId: number, body: MessageEditBody) {
    return this.reply("editMessage", [chatId, msgId, body], () => {
      const c = this.chats.find((x) => x.id === chatId);
      const m = this.messages.get(chatId)?.find((x) => x.id === msgId);
      if (!c || !m) return { ok: false as const, status: 404, error: "not found" };
      if (!this.isMember(c)) return { ok: false as const, status: 403, error: "not a member" };
      const flags = { ...(m.flags as Record<string, unknown>) };
      if ("text" in body) {
        if (m.sender !== this.state.principal) return { ok: false as const, status: 403, error: "own messages only" };
        m.text = body.text;
        flags.edited_at = "2026-12-15T10:00:00Z";
      } else if ("react" in body) {
        const r = { ...((flags.reactions as Record<string, string>) ?? {}) };
        if (body.react) r[this.state.principal] = body.react;
        else delete r[this.state.principal];
        flags.reactions = r;
      } else {
        m.text = "";
        m.attachments = [];
        delete flags.buttons;
        flags.deleted = true;
      }
      m.flags = flags;
      this.emit({ type: body && "delete" in body ? "message_deleted" : "message_updated", chat_id: chatId, message: structuredClone(m) });
      return { ok: true as const, value: structuredClone(m) };
    });
  }
  openThread(chatId: number, msgId: number) {
    return this.reply("openThread", [chatId, msgId], () => {
      const c = this.chats.find((x) => x.id === chatId);
      if (!c) return { ok: false as const, status: 404, error: "not found" };
      if (c.kind !== "direct") return { ok: false as const, status: 400, error: "threads are one layer: only a direct chat's message starts one" };
      const existing = this.chats.find((x) => x.kind === "thread" && x.root_message_id === msgId);
      if (existing) {
        if (existing.archived_at) {
          return { ok: false as const, status: 400, error: `thread ${existing.id} is archived: unarchive it to post` };
        }
        return { ok: true as const, value: structuredClone(existing) };
      }
      if (!this.isMember(c)) return { ok: false as const, status: 403, error: "not a member" };
      const t = chatOf(++this.next, c.members.map((m) => m.principal), { kind: "thread", parent_chat_id: chatId, root_message_id: msgId, title: c.title });
      this.chats.push(t);
      this.messages.set(t.id, []);
      const root = this.messages.get(chatId)!.find((x) => x.id === msgId);
      if (root) root.thread = { chat_id: t.id, reply_count: 0, last_at: null, unread: 0 };
      this.emit({ type: "thread_created", chat_id: chatId, root_message_id: msgId, thread: structuredClone(t) });
      return { ok: true as const, value: structuredClone(t) };
    });
  }
  /** As the server's: only this chat's run ends, and its status with it. */
  stopRun(chatId: number) {
    return this.reply("stopRun", [chatId], (): Result<{ stopped: boolean }> => {
      const c = this.chats.find((x) => x.id === chatId);
      if (!c) return { ok: false, status: 404, error: "not found" };
      const stopped = c.status === "working";
      if (stopped) c.status = "idle";
      return { ok: true, value: { stopped } };
    });
  }
  startThread(m: {
    chatId: number;
    text: string;
    refs?: string[];
    attachments: Attachment[];
    idempotencyKey: string;
    replyTo?: number;
    title?: string;
  }) {
    return this.reply("startThread", [m], () => {
      const c = this.chats.find((x) => x.id === m.chatId);
      if (!c) return { ok: false as const, status: 404, error: "not found" };
      if (c.kind !== "direct") {
        return { ok: false as const, status: 400, error: `chat ${c.id} is a ${c.kind} chat: threads open on messages of direct chats only (one layer)` };
      }
      if (!this.isMember(c)) return { ok: false as const, status: 403, error: `${this.state.principal} is not a member of chat ${c.id}` };
      if (c.archived_at) return { ok: false as const, status: 400, error: `chat ${c.id} is archived: unarchive it to post` };
      const k = `${m.chatId}:${m.idempotencyKey}`;
      const prior = this.keys.get(k);
      if (prior !== undefined) {
        const msg = this.messages.get(m.chatId)!.find((x) => x.id === prior)!;
        const existing = this.chats.find((x) => x.kind === "thread" && x.root_message_id === prior);
        if (!existing) {
          return { ok: false as const, status: 400, error: `idempotency_key was already used by message #${prior} without a thread` };
        }
        if (existing.archived_at) {
          return { ok: false as const, status: 400, error: `thread ${existing.id} is archived: unarchive it to post` };
        }
        return { ok: true as const, value: { message: structuredClone(msg), thread: structuredClone(existing) } };
      }
      if (!m.text.trim() && m.attachments.length === 0) {
        return { ok: false as const, status: 400, error: "text must not be empty" };
      }
      if (m.replyTo !== undefined && !this.messages.get(m.chatId)!.some((x) => x.id === m.replyTo)) {
        return { ok: false as const, status: 404, error: `message ${m.replyTo} of chat ${m.chatId} not found` };
      }
      const msg = this.say(m.chatId, this.state.principal, m.text, { attachments: m.attachments, replyTo: m.replyTo, refs: m.refs });
      this.keys.set(k, msg.id);
      const flatTitle = m.title?.trim() || m.text.trim().replace(/\s+/g, " ").slice(0, 80) || `thread on #${msg.id}`;
      const t = chatOf(++this.next, c.members.map((x) => x.principal), {
        kind: "thread",
        parent_chat_id: m.chatId,
        root_message_id: msg.id,
        title: flatTitle,
      });
      this.chats.push(t);
      this.messages.set(t.id, []);
      msg.thread = { chat_id: t.id, reply_count: 0, last_at: null, unread: 0 };
      this.emit({ type: "thread_created", chat_id: m.chatId, root_message_id: msg.id, thread: structuredClone(t) });
      return { ok: true as const, value: { message: structuredClone(msg), thread: structuredClone(t) } };
    });
  }
  updateChat(chatId: number, body: import("@axe-os/api-types").ChatEditBody) {
    return this.reply("updateChat", [chatId, body], () => {
      const c = this.chats.find((x) => x.id === chatId);
      if (!c) return { ok: false as const, status: 404, error: `chat ${chatId} not found` };
      const canManage =
        this.state.principal === "owner" ||
        c.members.some((m) => m.principal === this.state.principal && m.role === "owner");
      if (!canManage) return { ok: false as const, status: 403, error: `${this.state.principal} may not manage chat ${chatId}` };
      const wasArchived = !!c.archived_at;
      if (body.title !== undefined) {
        const trimmed = body.title.trim();
        if (c.kind === "thread" && !trimmed) {
          return { ok: false as const, status: 400, error: "title must not be empty" };
        }
        if (trimmed.length > 200 || /[\r\n]/.test(trimmed)) {
          return { ok: false as const, status: 400, error: "title: one line, at most 200 characters" };
        }
        c.title = trimmed;
      }
      if (body.archived === true) {
        c.archived_at = c.archived_at ?? "2026-12-18T13:20:00Z";
        c.status = "archived";
      } else if (body.archived === false) {
        c.archived_at = null;
        c.status = "idle";
      }
      c.updated_at = "2026-12-18T13:20:00Z";
      this.emit({ type: "chat_changed", chat_id: c.id, chat: structuredClone(c) });
      if (wasArchived !== !!c.archived_at && c.parent_chat_id != null) {
        const parent = this.chats.find((x) => x.id === c.parent_chat_id);
        if (parent) {
          const threads = this.chats.filter(
            (x) => x.kind === "thread" && x.parent_chat_id === parent.id && !x.archived_at && x.last_message != null,
          );
          parent.thread_summary = {
            total: threads.length,
            unread: threads.reduce((n, t) => n + t.unread, 0),
            working: threads.filter((t) => t.status === "working").length,
          };
          this.emit({ type: "chat_changed", chat_id: parent.id, chat: structuredClone(parent) });
        }
        if (c.root_message_id != null) {
          const root = this.messages.get(c.parent_chat_id)?.find((m) => m.id === c.root_message_id);
          if (root) {
            if (c.archived_at) {
              root.thread = null;
            } else {
              const replies = this.messages.get(c.id) ?? [];
              root.thread = {
                chat_id: c.id,
                reply_count: replies.length,
                last_at: replies[replies.length - 1]?.at ?? null,
                unread: c.unread,
              };
            }
            this.emit({ type: "message_updated", chat_id: c.parent_chat_id, message: structuredClone(root) });
          }
        }
      }
      return { ok: true as const, value: structuredClone(c) };
    });
  }
  pressButton(chatId: number, msgId: number, data: string, idempotencyKey: string) {
    return this.reply("pressButton", [chatId, msgId, data, idempotencyKey], () => {
      const c = this.chats.find((x) => x.id === chatId)!;
      if (!this.isMember(c)) return { ok: false as const, status: 403, error: "not a member" };
      const m = this.messages.get(chatId)?.find((x) => x.id === msgId);
      const b = ((m?.flags as { buttons?: [string, string][] }).buttons ?? []).find((x) => x[1] === data);
      if (!b) return { ok: false as const, status: 400, error: "no such button" };
      // As the server (messaging.rs `press`): the text is the data, the flags name the message and label.
      const press = this.say(chatId, this.state.principal, data, { kind: "button", flags: { press: { message: msgId, data, label: b[0] } } });
      return { ok: true as const, value: structuredClone(press) };
    });
  }
  markRead(chatId: number, seq: number) {
    return this.reply("markRead", [chatId, seq], () => ({ ok: true as const, value: null }));
  }
  uploadBlob(f: { name: string; mime: string; bytes: Uint8Array }) {
    return this.reply("uploadBlob", [f.name, f.mime, f.bytes.byteLength], () => {
      const sha = (this.next++).toString(16).padStart(64, "a");
      return { ok: true as const, value: { sha256: sha, name: f.name, mime: f.mime, size: f.bytes.byteLength } };
    });
  }
  private draftKey(chat: number) {
    return `${this.profiles.activation.activeId ?? "none"}\u0000${this.state.principal}\u0000${chat}`;
  }
  transcribe(a: VoiceAudio) {
    return this.reply<Transcribed>("transcribe", [a.mime, a.bytes.byteLength, a.language, a.model], () => ({ ok: true, value: { text: this.transcript, lang: "en", audioSecs: 2 } }));
  }
  cancelTranscribe() {
    this.live = null;
    return this.reply("cancelTranscribe", [], () => ({ ok: true as const, value: null }));
  }
  /** The live recording in progress: its id and how much audio came. */
  live: { id: string; bytes: number } | null = null;
  private liveCbs = new Set<(t: LiveText) => void>();
  private closeCbs = new Set<() => void>();
  startLive(id: string) {
    return this.reply("startLive", [], () => {
      this.live = { id, bytes: 0 };
      return { ok: true as const, value: null };
    });
  }
  liveAudio(id: string, pcm: Uint8Array) {
    if (this.live?.id === id) this.live.bytes += pcm.byteLength;
  }
  endLive(id: string) {
    return this.reply<Transcribed>("endLive", [this.live?.bytes], () => {
      if (this.live?.id !== id) return { ok: false as const, status: 409, error: "Transcription failed: this recording is over" };
      this.live = null;
      return { ok: true as const, value: { text: this.transcript, lang: "en" } };
    });
  }
  onLiveText(cb: (t: LiveText) => void) {
    this.liveCbs.add(cb);
    return () => void this.liveCbs.delete(cb);
  }
  /** The helper heard more of the recording in progress. */
  hears(fixed: string, text = "", id = this.live?.id) {
    if (id) this.liveCbs.forEach((f) => f({ id, fixed, text }));
  }
  /** The helper died. */
  liveCrash() {
    const id = this.live?.id;
    this.live = null;
    if (id) this.liveCbs.forEach((f) => f({ id, fixed: "", text: "", error: "Voice input stopped unexpectedly: nothing was added. Try again" }));
  }
  onWindowClosed(cb: () => void) {
    this.closeCbs.add(cb);
    return () => void this.closeCbs.delete(cb);
  }
  closeWindow() {
    this.closeCbs.forEach((f) => f());
  }
  /** Voice input's model, as Main picks it (`LocalStt.view`). */
  localStt(): LocalStt {
    return localStt({ configured: null, active: this.sttDefault, default: this.sttDefault, models: structuredClone(this.localModels) }, this.profiles.app.sttModel);
  }
  getLocalStt() {
    return this.reply("getLocalStt", [], () => ({ ok: true as const, value: this.localStt() }));
  }
  onLocalStt(cb: () => void) {
    this.sttCbs.add(cb);
    return () => void this.sttCbs.delete(cb);
  }
  private localModel(id: string) {
    const m = this.localModels.find((x) => x.id === id);
    if (!m) throw new Error(`no local model ${id}`);
    return m;
  }
  /** This Mac's models changed outside Desktop (Main says so: `onLocalStt`). */
  sttChanged() {
    this.sttCbs.forEach((f) => f());
  }
  /** A local download moved on (`done` of its size), or ended. */
  sttProgress(id: string, done: number) {
    Object.assign(this.localModel(id), { downloaded: done });
    this.sttCbs.forEach((f) => f());
  }
  sttFinish(id: string, error?: string) {
    const m = this.localModel(id);
    delete m.downloaded;
    delete m.total;
    Object.assign(m, error ? { status: "error", error } : { status: "installed" });
    this.sttCbs.forEach((f) => f());
  }
  installLocalStt(id: string) {
    return this.reply("installLocalStt", [id], () => {
      const m = this.localModel(id);
      if (m.status !== "downloading") Object.assign(m, { status: "downloading", downloaded: 0, total: m.sizeBytes, error: undefined });
      this.sttCbs.forEach((f) => f());
      return { ok: true as const, value: null };
    });
  }
  cancelLocalStt(id: string) {
    return this.reply("cancelLocalStt", [id], () => {
      const m = this.localModel(id);
      if (m.status !== "downloading") return { ok: false as const, status: 409, error: `${id} is not downloading` };
      delete m.downloaded;
      delete m.total;
      m.status = "not_installed";
      this.sttCbs.forEach((f) => f());
      return { ok: true as const, value: null };
    });
  }
  removeLocalStt(id: string) {
    return this.reply("removeLocalStt", [id], () => {
      this.localModel(id).status = "not_installed";
      this.sttCbs.forEach((f) => f());
      return { ok: true as const, value: null };
    });
  }
  private nodeView(node: string) {
    const v = this.nodeStt.get(node);
    if (!v) throw new Error(`no node ${node}`);
    return v;
  }
  getNodeStt(node: string) {
    return this.reply("getNodeStt", [node], () => ({ ok: true as const, value: structuredClone(this.nodeView(node)) }));
  }
  setNodeStt(node: string, model: string | null) {
    return this.reply("setNodeStt", [node, model], () => {
      const v = this.nodeView(node);
      if (model !== null && !v.models.some((m) => m.id === model)) return { ok: false as const, status: 400, error: `node ${node} does not support ${model}` };
      v.configured = model;
      v.active = model ?? v.default;
      const m = v.models.find((x) => x.id === v.active)!;
      if (m.status !== "installed") Object.assign(m, { status: "downloading", downloaded: 0, total: m.sizeBytes });
      return { ok: true as const, value: structuredClone(v) };
    });
  }
  installNodeStt(node: string, model: string) {
    return this.reply("installNodeStt", [node, model], () => {
      const m = this.nodeView(node).models.find((x) => x.id === model)!;
      Object.assign(m, { status: "downloading", downloaded: 0, total: m.sizeBytes });
      return { ok: true as const, value: null };
    });
  }
  cancelNodeStt(node: string, model: string) {
    return this.reply("cancelNodeStt", [node, model], () => {
      const m = this.nodeView(node).models.find((x) => x.id === model)!;
      delete m.downloaded;
      delete m.total;
      m.status = "not_installed";
      return { ok: true as const, value: null };
    });
  }
  removeNodeStt(node: string, model: string) {
    return this.reply("removeNodeStt", [node, model], () => {
      const v = this.nodeView(node);
      if (v.active === model) return { ok: false as const, status: 409, error: `${model} is the node's active model` };
      v.models.find((x) => x.id === model)!.status = "not_installed";
      return { ok: true as const, value: null };
    });
  }
  async getDraft(chatId: number) {
    return this.disk.get(this.draftKey(chatId)) ?? "";
  }
  setDraft(chatId: number, text: string) {
    this.calls.push({ method: "setDraft", args: [chatId, text] });
    if (text) this.disk.set(this.draftKey(chatId), text);
    else this.disk.delete(this.draftKey(chatId));
  }
  /** What `GET /api/refs` answers per ref; others are not found. */
  refs = new Map<string, ResolvedRef>();
  resolveRefs(refs: string[]) {
    return this.reply("resolveRefs", [refs], () => ({
      ok: true as const,
      value: [...new Set(refs)].map((r) => this.refs.get(r) ?? { ref: r, found: false, error: `${r} not found` }),
    }));
  }
  openPortal(ref?: string) {
    return this.reply("openPortal", [ref], () => ({ ok: true as const, value: null }));
  }
  async docComment() {
    return { ok: false as const, status: 503, error: "Comment writes unavailable in this fixture" };
  }
  openExternal(url: string) {
    return this.reply("openExternal", [url], () => ({ ok: true as const, value: null }));
  }
  /** What Copy put on the clipboard, last first. */
  clipboard: string[] = [];
  copyText(text: string) {
    return this.reply("copyText", [text], () => (this.clipboard.unshift(text), { ok: true as const, value: null }));
  }
  /** What the person picks in a link's menu. */
  menuPick: LinkMenuPick | null = null;
  linkMenu(link: MenuLink) {
    return this.reply("linkMenu", [link], () => ({ ok: true as const, value: this.menuPick }));
  }
  async blobText(sha256: string) {
    const bytes = this.blobs.get(sha256);
    return bytes ? { ok: true as const, value: new TextDecoder().decode(bytes) } : { ok: false as const, status: 404, error: "HTTP 404" };
  }
  /** No Main here, and no CSP to escape: a srcdoc frame. */
  htmlFrameUrl() {
    return undefined;
  }
  blobUrl(sha256: string) {
    const sha = sha256.toLowerCase();
    const bytes = this.blobs.get(sha);
    if (bytes) {
      const mime = this.blobMetas.get(sha)?.content_type || "application/octet-stream";
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return `data:${mime};base64,${btoa(bin)}`;
    }
    return blobUrl(sha256);
  }

  // ---- profiles -------------------------------------------------------------

  async getProfiles() {
    return structuredClone(this.profiles);
  }
  onProfiles(cb: (s: ProfilesState) => void) {
    this.profileCbs.add(cb);
    return () => void this.profileCbs.delete(cb);
  }
  /** What enrolling a remote profile's node gives: the host name, suffixed
   * past every taken one (never a taken slot). */
  enroll(server: string): NodeEnrollment {
    let name = this.hostName;
    for (let i = 2; this.takenNodes.has(name); i++) name = `${this.hostName}-${i}`;
    this.takenNodes.add(name);
    return { name, requested: this.hostName, pubkey: "fE6RnQo3vQv8XhG0E0a8mXqL3bA2s1QW9t9wQk5RmRs", server };
  }
  createProfile(p: NewProfile, activate: boolean) {
    if (p.server.mode === "remote" && p.server.apiKey) this.keysSent.push(p.server.apiKey);
    if (p.node.nodeKey) this.keysSent.push(p.node.nodeKey);
    if (p.node.joinCode) this.keysSent.push(p.node.joinCode);
    return this.reply("createProfile", [p.server.mode, p.node.enabled, activate], () => this.createProfileNow(p, activate));
  }
  private createProfileNow(p: NewProfile, activate: boolean) {
    {
      const name = p.name ?? (p.server.mode === "local" ? "This Mac" : new URL(p.server.url).host);
      let id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (this.profiles.profiles.some((x) => x.id === id)) id = `${id}-${this.profiles.profiles.length + 1}`;
      const v: ProfileView =
        p.server.mode === "local"
          ? localView(id, name, p.node.enabled)
          : {
              id,
              name,
              server: { mode: "remote", url: p.server.url, hasKey: !!p.server.apiKey },
              node: p.node.enabled
                ? { enabled: true, dir: `/profiles/${id}/node`, hasKey: !!p.node.nodeKey, ...(p.node.nodeKey ? {} : { enrollment: this.enroll(p.server.url) }) }
                : { enabled: false },
              client: {},
            };
      if (!this.uiStates.has(id)) this.uiStates.set(id, structuredClone(FRESH_UI_STATE));
      this.setProfiles({ profiles: [...this.profiles.profiles, v] });
      if (activate) {
        this.activate(id);
        // As Main: an unfinished first run goes with the switch.
        this.setProfiles({ profiles: this.profiles.profiles.filter((x) => !x.setup) });
      }
      return { ok: true as const, value: v };
    }
  }
  updateProfile(id: string, patch: ProfilePatch) {
    for (const k of [patch.apiKey, patch.nodeKey]) if (k) this.keysSent.push(k);
    return this.reply("updateProfile", [id, Object.keys(patch).sort()], () => {
      const v = structuredClone(this.profiles.profiles.find((x) => x.id === id));
      if (!v) return { ok: false as const, status: 404, error: `no profile ${id}` };
      if (patch.name) v.name = patch.name;
      if (v.server.mode === "remote") {
        if (patch.url) v.server.url = patch.url;
        if (patch.apiKey) v.server.hasKey = true;
      } else if (patch.listen) v.server.listen = patch.listen;
      if (patch.nodeEnabled === true && !v.node.enabled) {
        const enrollment = v.node.enrollment ?? (v.server.mode === "remote" ? this.enroll(v.server.url) : undefined);
        v.node = { enabled: true, dir: `/profiles/${id}/node`, hasKey: false, ...(enrollment ? { enrollment } : {}) };
      }
      if (patch.nodeEnabled === false) {
        const kept = v.node.enrollment;
        if (patch.removeNode && kept) this.removedNodes.push(kept.name);
        v.node = { enabled: false, ...(kept && !patch.removeNode ? { enrollment: kept } : {}) };
      }
      if (patch.nodeKey && v.node.enabled) v.node.hasKey = true;
      if (patch.companionSide) v.client = { ...v.client, companionSide: patch.companionSide };
      if (patch.sideWidth) v.client = { ...v.client, sideWidth: patch.sideWidth };
      if (patch.railWidth) v.client = { ...v.client, railWidth: patch.railWidth };
      if (patch.inboxRailWidth) v.client = { ...v.client, inboxRailWidth: patch.inboxRailWidth };
      this.setProfiles({ profiles: this.profiles.profiles.map((x) => (x.id === id ? v : x)) });
      return { ok: true as const, value: v };
    });
  }
  deleteProfile(id: string, o: NodeLeave = {}) {
    return this.reply("deleteProfile", [id, o], () => {
      const e = this.profiles.profiles.find((x) => x.id === id)?.node.enrollment;
      if (o.removeNode && e) this.removedNodes.push(e.name);
      if (this.profiles.activation.activeId === id) this.activate(null);
      this.setProfiles({ profiles: this.profiles.profiles.filter((x) => x.id !== id) });
      return { ok: true as const, value: null };
    });
  }
  switchProfile(id: string) {
    return this.reply("switchProfile", [id], () => {
      this.activate(id);
      return { ok: true as const, value: this.profiles.activation };
    });
  }
  restartDaemons() {
    return this.reply("restartDaemons", [], () => {
      const id = this.profiles.activation.activeId;
      if (id) this.activate(id);
      return { ok: true as const, value: this.profiles.activation };
    });
  }
  getPairing() {
    return this.reply("getPairing", [], () => ({ ok: true as const, value: this.pairing && { ...this.pairing } }));
  }
  onPairing(cb: (p: PairingRequest) => void) {
    this.pairingCbs.add(cb);
    return () => void this.pairingCbs.delete(cb);
  }
  dismissPairing() {
    return this.reply("dismissPairing", [], () => {
      this.pairing = null;
      return { ok: true as const, value: null };
    });
  }
  /** Main trades the link's code for a key (a refusal: `failing`). */
  connectPairing(o: { node: boolean }) {
    return this.reply("connectPairing", [o.node], () => {
      const p = this.pairing;
      if (!p?.pair) return { ok: false as const, status: 409, error: "No pairing link is waiting" };
      // Main trades the code; the key it gets never crosses to the renderer.
      const created = this.createProfileNow({ name: p.host, server: { mode: "remote", url: p.server, apiKey: "axe_k_from_pairing" }, node: o.node ? { enabled: true } : { enabled: false } }, true);
      this.pairing = null;
      return created;
    });
  }
  /** An `axe-desktop://connect` link arrives (Main parsed it). */
  pushPairing(p: PairingRequest) {
    this.pairing = p;
    for (const cb of this.pairingCbs) cb({ ...p });
  }
  testConnection(t: { url?: string; apiKey?: string; profileId?: string }) {
    if (t.apiKey) this.keysSent.push(t.apiKey);
    return this.reply("testConnection", [t.url, t.profileId], () => ({ ok: true as const, value: { ...this.probe } }));
  }
  detectLocalServer() {
    return this.reply("detectLocalServer", [], () => ({ ok: true as const, value: { running: this.localRunning } }));
  }
  setAppSettings(patch: AppSettingsPatch) {
    return this.reply("setAppSettings", [patch], () => {
      const app = this.profiles.app;
      this.setProfiles({
        app: {
          ...app,
          ...patch,
          notifications: { ...app.notifications, ...patch.notifications },
          rc: {
            ...app.rc,
            ...patch.rc,
            allowedBots: patch.rc?.allowedBots ? [...patch.rc.allowedBots] : [...app.rc.allowedBots],
            mutedBots: patch.rc?.mutedBots ? [...patch.rc.mutedBots] : [...app.rc.mutedBots],
          },
        },
      });
      if (patch.sttModel !== undefined) this.sttChanged();
      return { ok: true as const, value: this.profiles.app };
    });
  }
  revealDir(id: string, part: "server" | "node", what?: "log") {
    return this.reply("revealDir", what ? [id, part, what] : [id, part], () => ({ ok: true as const, value: null }));
  }

  // ---- the axe command ------------------------------------------------------

  setCli(entries: CliEntry[]) {
    this.cli = cliStatus(entries);
    return this;
  }
  getCli() {
    return this.reply("getCli", [], () => ({ ok: true as const, value: structuredClone(this.cli) }));
  }
  installCli(o: CliInstallOptions = {}) {
    return this.reply("installCli", [o], (): Result<CliInstallResult> => {
      const spots = [SYSTEM, `${this.cli.userDir}/axe`];
      const entries = this.cli.entries;
      const at = (p: string) => entries.find((e) => e.path === p);
      const ours = spots.find((p) => at(p)?.kind === "bundled");
      if (ours) return { ok: true as const, value: { outcome: "already" as const, path: ours, offPath: false, status: structuredClone(this.cli) } };
      const active = this.cli.active;
      const manual = o.replaceManual && active?.kind === "manual" && spots.includes(active.path) ? active.path : undefined;
      const free = manual ?? spots.find((p) => at(p)?.kind !== "manual");
      if (!free) return { ok: true as const, value: { outcome: "manual_present" as const, path: spots.find((p) => at(p))!, status: structuredClone(this.cli) } };
      const was = at(free);
      this.setCli([...entries.filter((e) => e.path !== free), { path: free, kind: "bundled", target: BUNDLED, onPath: true }]);
      return {
        ok: true as const,
        value: { outcome: was?.kind === "stale" ? ("repaired" as const) : ("installed" as const), path: free, backup: manual ? `${free}.bak` : undefined, offPath: false, status: structuredClone(this.cli) },
      };
    });
  }
  repairCli() {
    return this.reply("repairCli", [], () => {
      const repaired = this.cli.entries.filter((e) => e.kind === "stale").map((e) => e.path);
      this.setCli(this.cli.entries.map((e) => (e.kind === "stale" ? { ...e, kind: "bundled" as const, target: BUNDLED } : e)));
      return { ok: true as const, value: { repaired, failed: [], status: structuredClone(this.cli) } };
    });
  }
  copyShellEnv(id: string) {
    return this.reply("copyShellEnv", [id], () => ({
      ok: true as const,
      value: { text: `export AXE_SERVER=http://127.0.0.1:8790\nexport AXE_CONFIG=/profiles/${id}/server/config.toml\n` },
    }));
  }
  copyPathLine() {
    return this.reply("copyPathLine", [], () => ({ ok: true as const, value: { text: this.cli.pathLine } }));
  }

  // ---- Desktop's own updates ---------------------------------------------------

  setUpdates(patch: Partial<UpdateState>) {
    this.updates = { ...this.updates, ...patch };
    const s = structuredClone(this.updates);
    for (const cb of this.updateCbs) cb(s);
    return this;
  }
  getUpdates() {
    return Promise.resolve(structuredClone(this.updates));
  }
  onUpdates(cb: (s: UpdateState) => void) {
    this.updateCbs.add(cb);
    return () => void this.updateCbs.delete(cb);
  }
  checkUpdates() {
    return this.reply("checkUpdates", [], () => {
      const r = this.nextRelease;
      const phase = !r ? ("up_to_date" as const) : this.updates.mode === "signed" ? ("ready" as const) : ("available" as const);
      this.setUpdates({ phase, release: r, held: null, failure: null, error: null, checkedAt: "2026-12-15T12:00:00.000Z" });
      return { ok: true as const, value: structuredClone(this.updates) };
    });
  }
  downloadUpdate() {
    return this.reply("downloadUpdate", [], () => ({ ok: true as const, value: null }));
  }
  installUpdate() {
    return this.reply("installUpdate", [], () => ({ ok: true as const, value: null }));
  }

  /** The chats the renderer last said it shows (not in `calls`: it reports often). */
  viewing: number[] = [];
  /** Whether Main would offer notifications (the opt-in card). */
  notifyOffer = false;
  /** Whether a bot has answered yet: not before, but maybe later. */
  notifyLater = false;
  /** Whether the default subscriptions were written. */
  notifyEnabled = false;
  private openTargetCbs = new Set<() => void>();
  /** What Main holds for the window (`OpenTargets`): taken once, a ref only when connected. */
  openTarget: OpenTarget | null = null;
  private openSettingsCbs = new Set<(section: SettingsSection | null) => void>();
  private closeActivePaneCbs = new Set<(cmd: CloseActivePaneCommand) => void>();
  private newTabCbs = new Set<(cmd: NewTabCommand) => void>();
  setViewing(chatIds: number[]) {
    this.viewing = [...chatIds];
    this.hub.setViewing(chatIds);
  }
  onOpenTarget(cb: () => void) {
    this.openTargetCbs.add(cb);
    return () => void this.openTargetCbs.delete(cb);
  }
  async takeOpenTarget(_profileId: string, connected: boolean) {
    const t = this.openTarget;
    if (!t || (t.kind === "ref" && !connected)) return { ok: true as const, value: null };
    this.openTarget = null;
    return { ok: true as const, value: t };
  }
  onOpenSettings(cb: (section: SettingsSection | null) => void) {
    this.openSettingsCbs.add(cb);
    return () => void this.openSettingsCbs.delete(cb);
  }
  emitOpenSettings(section: SettingsSection | null) {
    for (const cb of this.openSettingsCbs) cb(section);
  }
  onCloseActivePane(cb: (cmd: CloseActivePaneCommand) => void) {
    this.closeActivePaneCbs.add(cb);
    return () => void this.closeActivePaneCbs.delete(cb);
  }
  emitCloseActivePane(cmd: CloseActivePaneCommand) {
    for (const cb of this.closeActivePaneCbs) cb(cmd);
  }
  onNewTab(cb: (cmd: NewTabCommand) => void) {
    this.newTabCbs.add(cb);
    return () => void this.newTabCbs.delete(cb);
  }
  emitNewTab(cmd: NewTabCommand) {
    for (const cb of this.newTabCbs) cb(cmd);
  }
  private selectTabCbs = new Set<(cmd: SelectTabCommand) => void>();
  onSelectTab(cb: (cmd: SelectTabCommand) => void) {
    this.selectTabCbs.add(cb);
    return () => void this.selectTabCbs.delete(cb);
  }
  emitSelectTab(cmd: SelectTabCommand) {
    for (const cb of this.selectTabCbs) cb(cmd);
  }
  private rcCbs = new Set<(id: number, call: RcUiCall) => void>();
  private rcDriveCbs = new Set<(view: RcDriveView) => void>();
  /** The window's answers to remote-control calls, by call id. */
  rcReplies = new Map<number, RcUiReply>();
  rcStates: Record<string, unknown>[] = [];
  rcDrive: RcDriveView = structuredClone(EMPTY_RC_DRIVE);
  rcHumanInputs = 0;
  onRcCall(cb: (id: number, call: RcUiCall) => void) {
    this.rcCbs.add(cb);
    return () => void this.rcCbs.delete(cb);
  }
  rcReply(id: number, reply: RcUiReply) {
    this.rcReplies.set(id, reply);
  }
  rcState(patch: Record<string, unknown>) {
    this.rcStates.push(patch);
  }
  async getRcDrive() {
    return structuredClone(this.rcDrive);
  }
  onRcDrive(cb: (view: RcDriveView) => void) {
    this.rcDriveCbs.add(cb);
    return () => void this.rcDriveCbs.delete(cb);
  }
  setRcDrive(view: RcDriveView) {
    this.rcDrive = structuredClone(view);
    for (const cb of this.rcDriveCbs) cb(structuredClone(this.rcDrive));
  }
  rcRespondConsent(id: string, decision: RcConsentDecision) {
    return this.reply("rcRespondConsent", [id, decision], () => ({ ok: true as const, value: null }));
  }
  rcTakeOver() {
    return this.reply("rcTakeOver", [], () => ({ ok: true as const, value: null }));
  }
  /** As Main keeps it: the permission shows in the drive view, which arrives in a message of its own. */
  rcTour(bot: string | null) {
    return this.reply("rcTour", [bot], () => {
      if (this.rcDrive.tour !== bot) queueMicrotask(() => this.setRcDrive({ ...this.rcDrive, tour: bot }));
      return { ok: true as const, value: null };
    });
  }
  rcResume() {
    return this.reply("rcResume", [], () => ({ ok: true as const, value: null }));
  }
  rcUndo(changeId?: number) {
    return this.reply("rcUndo", [changeId], () => ({ ok: true as const, value: null }));
  }
  async rcAnswer(id: string, answer: RcAnswer) {
    return this.reply("rcAnswer", [id, answer], () => ({ ok: true as const, value: null }));
  }
  rcTyping: string[] = [];
  rcAnswerTyping(id: string) {
    this.rcTyping.push(id);
  }
  rcHumanInput() {
    this.rcHumanInputs += 1;
  }
  /** A remote-control call from Main's RcHost. */
  emitRcCall(id: number, call: RcUiCall) {
    for (const cb of this.rcCbs) cb(id, call);
  }
  /** A notification click in Main. */
  clickNotification(t: OpenTarget) {
    this.openTarget = t;
    for (const cb of this.openTargetCbs) cb();
  }
  notificationOffer() {
    return this.reply("notificationOffer", [], () => ({ ok: true as const, value: { offer: this.notifyOffer && !this.profiles.app.notifications.offerDismissed, ...(this.notifyLater && !this.notifyOffer ? { later: true } : {}) } }));
  }
  /** The owner's subscriptions and delivery subscribers on the server. */
  subscriptions: Subscription[] = [];
  sinks: NotificationSink[] = [
    { sink: "desktop", enabled: true, config: {} },
    { sink: "telegram", enabled: false, config: {} },
  ];
  getNotificationRules() {
    return this.reply("getNotificationRules", [], () => ({ ok: true as const, value: structuredClone({ subscriptions: this.subscriptions, sinks: this.sinks }) }));
  }
  private targetOf(t: RuleTarget): [string, string] {
    if ("all" in t) return ["all", "*"];
    if ("chat" in t) return ["chat", t.chat];
    if ("bot" in t) return ["bot", t.bot];
    if ("service" in t) return ["service", "*"];
    return ["routine", "*"];
  }
  setNotificationRule(rule: RuleBody) {
    return this.reply("setNotificationRule", [rule], () => {
      const [target_kind, target_id] = this.targetOf(rule);
      const s: Subscription = { principal: "owner", target_kind, target_id, wake: [...rule.wake] };
      this.subscriptions = [...this.subscriptions.filter((x) => !(x.target_kind === target_kind && x.target_id === target_id)), s];
      return { ok: true as const, value: s };
    });
  }
  removeNotificationRule(t: RuleTarget) {
    return this.reply("removeNotificationRule", [t], () => {
      const [k, id] = this.targetOf(t);
      this.subscriptions = this.subscriptions.filter((x) => !(x.target_kind === k && x.target_id === id));
      return { ok: true as const, value: null };
    });
  }
  setNotificationSink(c: SinkChange) {
    return this.reply("setNotificationSink", [c], (): Result<NotificationSink> => {
      if (c.sink === "telegram" && c.enabled && !(c.config?.bot ?? this.sinks[1].config.bot)) return { ok: false, status: 400, error: "the telegram sink needs a bot to send through (config.bot)" };
      const i = c.sink === "desktop" ? 0 : 1;
      const old = this.sinks[i];
      this.sinks[i] = { ...old, enabled: c.enabled ?? old.enabled, config: c.config ?? old.config };
      return { ok: true, value: structuredClone(this.sinks[i]) };
    });
  }
  telemetry() {}
  openNotificationSettings() {
    return this.reply("openNotificationSettings", [], () => ({ ok: true as const, value: null }));
  }
  enableNotifications() {
    return this.reply("enableNotifications", [], () => {
      this.notifyEnabled = true;
      this.notifyOffer = false;
      return { ok: true as const, value: null };
    });
  }
}

/** The harness table as `GET /api/runtimes` and the logins answer it (a subset of `harness.rs`). */
type MockHarness = {
  harness: string;
  display: string;
  methods: { method: string; label: string; check?: { prefix: string; min: number; max: number } }[];
  providers: { id: string; label: string; custom: boolean }[];
  device: { url: string | null; code: string | null };
};
export const HARNESSES: MockHarness[] = [
  {
    harness: "claude-code",
    display: "Claude",
    methods: [
      { method: "device", label: "web sign-in" },
      { method: "token", label: "setup-token token", check: { prefix: "sk-ant-oat01-", min: 90, max: 256 } },
      { method: "api_key", label: "API key", check: { prefix: "sk-ant-", min: 40, max: 256 } },
    ],
    providers: [],
    device: { url: "https://claude.ai/oauth/authorize?code=true&client_id=test", code: null },
  },
  {
    harness: "codex",
    display: "Codex",
    methods: [
      { method: "device", label: "device code" },
      { method: "api_key", label: "API key", check: { prefix: "sk-", min: 20, max: 512 } },
    ],
    providers: [],
    device: { url: "https://auth.openai.com/codex/device", code: "WDXJ-9K4P" },
  },
  {
    harness: "antigravity",
    display: "Antigravity",
    methods: [{ method: "device", label: "Google sign-in" }],
    providers: [],
    device: { url: "https://accounts.google.com/o/oauth2/auth?client_id=test", code: null },
  },
  {
    harness: "opencode",
    display: "OpenCode",
    methods: [],
    providers: [
      { id: "openrouter", label: "OpenRouter", custom: false },
      { id: "custom", label: "Other", custom: true },
    ],
    device: { url: null, code: null },
  },
];

/** A runtime as the node reports it: signed in, or just added. */
export function runtimeOf(harness: string, name: string, ready: boolean): RuntimeReport {
  const h = HARNESSES.find((x) => x.harness === harness);
  return {
    name,
    harness,
    state: ready ? "ok" : "needs_login",
    pending: !ready,
    healthy: ready,
    never_logged_in: !ready,
    last_failure: null,
    logins: (h?.methods ?? []).map(({ method, label }) => ({ method, label })),
    login_providers: h?.providers ?? [],
    quota: null,
    in_use: 0,
    until: null,
  };
}

const BUNDLED = "/Applications/Axe Desktop.app/Contents/Resources/bin/axe";
const SYSTEM = "/usr/local/bin/axe";

/** A status as Main's CliInstaller would report `entries` (PATH order). */
export function cliStatus(entries: CliEntry[]): CliStatus {
  const onPath = entries.filter((e) => e.onPath);
  const active = onPath[0] ?? null;
  const ours = onPath.find((e) => e.kind === "bundled");
  return {
    bundled: BUNDLED,
    entries,
    owner: null,
    active,
    installed: entries.find((e) => e.kind === "bundled")?.path ?? null,
    manual: entries.some((e) => e.kind === "manual"),
    shadow: active && ours && active.kind !== "bundled" ? { by: active.path, hides: ours.path } : null,
    userDir: "/Users/me/.local/bin",
    userDirOnPath: true,
    pathLine: 'export PATH="$HOME/.local/bin:$PATH"',
  };
}

function localView(id: string, name: string, node = true): ProfileView {
  return {
    id,
    name,
    server: { mode: "local", dir: `/profiles/${id}/server`, listen: "127.0.0.1:8790", auth: false, hasKey: false },
    node: node ? { enabled: true, dir: `/profiles/${id}/node`, hasKey: false } : { enabled: false },
    client: {},
  };
}

/** A microphone that "hears" a fixed level, with a list of inputs to pick
 * from; it records every start and how each recording ended. */
export class FakeMic implements Recorder {
  level = 0.5;
  mics: Microphone[] = [
    { id: "mic-builtin", label: "MacBook Pro Microphone" },
    { id: "mic-usb", label: "USB Audio Interface" },
  ];
  /** The device each start asked for. */
  starts: (string | undefined)[] = [];
  ended: ("stopped" | "cancelled")[] = [];
  /** Starts fail with this (e.g. a NotAllowedError). */
  fail: Error | null = null;
  private cbs = new Set<() => void>();
  /** Raw audio is not available (an old machine). */
  noPcm = false;
  async start({ deviceId, onPcm }: Parameters<Recorder["start"]>[0]): Promise<Recording> {
    this.starts.push(deviceId);
    if (this.fail) throw this.fail;
    const fellBack = !!deviceId && !this.mics.some((m) => m.id === deviceId);
    let done = false;
    onPcm?.(this.noPcm ? null : new Uint8Array(3200));
    return {
      fellBack,
      level: () => this.level,
      stop: async () => {
        if (!done) {
          this.ended.push("stopped");
          if (!this.noPcm) onPcm?.(new Uint8Array(2));
        }
        done = true;
        return { bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]), mime: "audio/webm;codecs=opus" };
      },
      cancel: () => {
        if (!done) this.ended.push("cancelled");
        done = true;
      },
    };
  }
  async devices() {
    return this.mics;
  }
  onDevicesChange(cb: () => void) {
    this.cbs.add(cb);
    return () => this.cbs.delete(cb);
  }
  async pcm(bytes: Uint8Array) {
    return new Uint8Array(bytes.byteLength * 2);
  }
  /** Plugs in or removes inputs. */
  setMics(m: Microphone[]) {
    this.mics = m;
    this.cbs.forEach((f) => f());
  }
}
export const fakeRecorder = new FakeMic();

/** Wraps a minimal `{ pageChats }` mock in a real `AxeDataHub` + `HubIpcBridge` for unit tests. */
export function withMockHub(
  api: Pick<AxeApi, "pageChats"> &
    Partial<AxeApi> & { searchResources?: (q: import("../shared/api-types").SearchQuery) => Promise<Result<import("../shared/api-types").SearchResponse>> },
): AxeApi {
  if (api.hubSubscribe) return api as AxeApi;
  const patchCbs = new Set<(p: ViewPatch) => void>();
  const nope = async () => ({ ok: false as const, status: 501, error: "unused" });
  const hub = new AxeDataHub({
    transport: {
      listChats: nope,
      pageChats: (q) => api.pageChats(q),
      ...(api.searchResources ? { searchResources: (q) => api.searchResources!(q) } : {}),
      listMessages: nope,
      resolveRefs: nope,
      sendMessage: nope,
      editMessage: nope,
      pressButton: nope,
      openThread: nope,
      startThread: nope,
      pairChat: nope,
      markRead: nope,
    },
    coalesceMs: 0,
  });
  const bridge = new HubIpcBridge({ hub, flushMs: 0 });
  const sender: WebContentsLike = {
    id: 1,
    isDestroyed: () => false,
    send: (_ch: string, payload: unknown) => {
      for (const cb of patchCbs) cb(payload as ViewPatch);
    },
    once: () => {},
    on: () => {},
  };
  return {
    ...api,
    hubSubscribe: async (view: ViewSpec) => bridge.subscribe(sender, view),
    hubUnsubscribe: (subId: string) => bridge.unsubscribe(sender.id, subId),
    hubTouch: (scope: TouchScope, opts?: { force?: boolean }) => bridge.touch(scope, opts),
    hubAction: <A extends HubAction>(action: A) => bridge.action(action),
    hubResync: async (subId: string) => bridge.resync(sender.id, subId),
    onHubPatch: (cb: (p: ViewPatch) => void) => {
      patchCbs.add(cb);
      return () => void patchCbs.delete(cb);
    },
  } as AxeApi;
}
