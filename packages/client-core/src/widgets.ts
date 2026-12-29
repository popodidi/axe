/**
 * Every widget built into Axe, once. Each client takes its titles, icons,
 * search entries and content from this list: described widgets come as blocks
 * (blocks.ts), and for the `custom` ones the client brings a component.
 */
import { custom, NO_VALUES, type Values, type Widget } from "./widget";
import { fleet } from "./widget-fleet";
import { runs } from "./widget-runs";
import { services } from "./widget-services";
import { tasks } from "./widget-tasks";

/** The longest web link Axe opens, in characters: about what servers take. */
export const MAX_WEB_URL = 8192;

const doc = custom({
  id: "axe.doc",
  title: "Document",
  short: "Doc",
  icon: [{ path: "M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" }, { path: "M9.25 2.5v3h3M5.75 8.25h4.5M5.75 10.75h3" }],
  heading: (i) => String(i.path ?? "Document"),
  views: ["doc.detail", "doc.log", "doc.comments"],
  inputs: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", minLength: 1, maxLength: 512 },
      version: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  settings: {
    type: "object",
    additionalProperties: false,
    properties: {
      railTab: { type: "string", enum: ["info", "comments"] },
      tocOpen: { type: "boolean" },
      readingMode: { type: "boolean" },
      codeWrap: { type: "boolean" },
    },
  },
  defaults: { railTab: "info", tocOpen: true, readingMode: false, codeWrap: false },
});

const blob = custom({
  id: "axe.blob",
  title: "Blob",
  icon: [{ path: "M10.75 4.75 6.5 9a1.5 1.5 0 0 0 2.12 2.12l4.25-4.25a3 3 0 1 0-4.24-4.24L4.25 7a4.5 4.5 0 0 0 6.36 6.36l3.14-3.14" }],
  heading: (i) => String(i.name ?? (typeof i.sha256 === "string" ? i.sha256.slice(0, 12) : "Blob")),
  views: ["blob.meta"],
  inputs: {
    type: "object",
    additionalProperties: false,
    required: ["sha256"],
    properties: {
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      name: { type: "string", maxLength: 255 },
    },
  },
  settings: { type: "object", additionalProperties: false, properties: { fitMode: { type: "string", enum: ["fit", "actual"] } } },
  defaults: { fitMode: "fit" },
});

const task = custom({
  id: "axe.task",
  title: "Task",
  icon: [{ box: [2.75, 2.75, 10.5, 10.5, 2.25] }, { path: "M5.5 8.25 7.25 10 10.75 6" }],
  heading: (i) => `Task #${String(i.taskId ?? "")}`,
  views: ["task.detail", "task.events", "task.runs", "run.log", "run.meta"],
  inputs: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId: { type: "integer", minimum: 1 } } },
  settings: { type: "object", additionalProperties: false, properties: { tab: { type: "string", enum: ["spec", "artifacts", "events", "runs"] } } },
  defaults: { tab: "spec" },
});

const chat = custom({
  id: "axe.chat",
  title: "Chat",
  icon: [{ path: "M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-2.75 2V11H4.5A1.5 1.5 0 0 1 3 9.5v-5Z" }],
  heading: (i) => `Chat #${String(i.chatId ?? "")}`,
  views: ["chats.summary", "chat.messages", "refs.batch"],
  inputs: {
    type: "object",
    additionalProperties: false,
    required: ["chatId"],
    properties: { chatId: { type: "integer", minimum: 1 }, threadId: { type: "integer", minimum: 1 } },
  },
  settings: { type: "object", additionalProperties: false, properties: { showHeader: { type: "boolean" } } },
  defaults: { showHeader: true },
});

const browser = custom({
  id: "axe.browser",
  title: "Browser",
  icon: [{ circle: [8, 8, 5.5] }, { path: "M2.75 8h10.5M8 2.5c1.5 1.5 2.25 3.4 2.25 5.5S9.5 12 8 13.5C6.5 12 5.75 10.1 5.75 8S6.5 4 8 2.5Z" }],
  heading: (i) => (typeof i.tunnelId === "string" ? `Tunnel ${i.tunnelId}` : String(i.url ?? "Browser")),
  views: ["tunnels.detail"],
  inputs: {
    type: "object",
    additionalProperties: false,
    oneOf: [{ required: ["url"] }, { required: ["tunnelId"] }],
    properties: {
      url: { type: "string", minLength: 1, maxLength: MAX_WEB_URL },
      tunnelId: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  settings: { type: "object", additionalProperties: false, properties: { zoomFactor: { type: "number", minimum: 0.5, maximum: 2.0 } } },
  defaults: { zoomFactor: 1 },
});

/** Spend, a daily series and a breakdown over a time range. */
const cost = custom({
  id: "axe.cost",
  title: "Cost & Usage",
  short: "Cost",
  icon: [{ path: "M2.75 13.25h10.5" }, { path: "M4.25 13.25v-4M7.25 13.25v-7M10.25 13.25v-5M13.25 13.25V3.5" }],
  search: { hint: "Spend and usage", words: "cost & usage spend tokens stats" },
  overview: true,
  heading: () => "Usage",
  views: ["stats.cost"],
  inputs: NO_VALUES,
  settings: {
    type: "object",
    additionalProperties: false,
    properties: {
      range: { type: "string", enum: ["24h", "7d", "30d"] },
      breakdown: { type: "string", enum: ["model", "runtime", "bot"] },
    },
  },
  defaults: { range: "7d", breakdown: "model" },
});

/** One run of a task or a bot, live or finished: `run:task/12`, `run:bot/34`. */
const run = custom({
  id: "axe.run",
  title: "Run",
  icon: runs.icon,
  heading: (i) => `${i.source === "bot" ? "Bot run" : "Run"} #${String(i.runId ?? "")}`,
  views: ["run.log", "run.meta", "runs.list", "nodes.list", "refs.batch"],
  inputs: {
    type: "object",
    additionalProperties: false,
    required: ["source", "runId"],
    properties: { source: { type: "string", enum: ["task", "bot"] }, runId: { type: "integer", minimum: 1 } },
  },
  settings: {
    type: "object",
    additionalProperties: false,
    properties: {
      /** Opened from a chat: true moves on to the chat's next run, false once the reader went back to an older one. */
      follow: { type: "boolean" },
    },
  },
  defaults: {},
});

/** Escalated tasks and unrated asks: what waits on the owner. */
const attention = custom({
  id: "axe.attention",
  title: "Attention",
  icon: [{ path: "M8 2.25a4 4 0 0 0-4 4v2.5l-1.25 2.5h10.5L12 8.75v-2.5a4 4 0 0 0-4-4Z" }, { path: "M6.5 13.25a1.5 1.5 0 0 0 3 0" }],
  search: { hint: "Escalations and asks", words: "attention escalations escalated asks inbox waiting queue" },
  overview: true,
  heading: () => "Waiting on you",
  views: ["tasks.list", "asks.list"],
  inputs: NO_VALUES,
  settings: { type: "object", additionalProperties: false, properties: { since: { type: "string", enum: ["24h", "7d", "30d"] } } },
  defaults: { since: "7d" },
});

/** Goals with their state, bots and budget, and the routines that create tasks. */
const goals = custom({
  id: "axe.goals",
  title: "Goals",
  icon: [{ circle: [8, 8, 5.5] }, { circle: [8, 8, 2.5] }],
  search: { hint: "Goals and routines", words: "goals goal routines routine okr" },
  overview: true,
  heading: () => "Goals",
  views: ["goals.list", "routines.list"],
  inputs: NO_VALUES,
  settings: {
    type: "object",
    additionalProperties: false,
    properties: { tab: { type: "string", enum: ["goals", "routines"] }, filter: { type: "string", enum: ["open", "all"] } },
  },
  defaults: { tab: "goals", filter: "open" },
});

/** The live work across bots and nodes, with the instance's health, stats, tasks and automation. */
const pulse = custom({
  id: "axe.pulse",
  title: "Pulse",
  icon: [{ circle: [3.5, 4, 1.5] }, { circle: [3.5, 12, 1.5] }, { circle: [12.5, 8, 1.75] }, { path: "M5 4c3 0 2.5 4 5.75 4M5 12c3 0 2.5-4 5.75-4" }],
  search: { hint: "Live work across bots and nodes", words: "pulse live overview graph health status dashboard" },
  overview: true,
  heading: () => "All bots",
  views: [
    "tasks.list",
    "task.detail",
    "bots.list",
    "nodes.list",
    "node.metrics",
    "runtimes.list",
    "stats.cost",
    "stats.history",
    "stats.attention",
    "services.list",
    "routines.list",
  ],
  inputs: NO_VALUES,
  settings: { type: "object", additionalProperties: false, properties: { bot: { type: "string", maxLength: 128 }, lens: { type: "string", enum: ["you", "runs"] } } },
  defaults: { lens: "you" },
});

/** A shell on this computer or a node. Its inputs say where the shell runs, never what it runs. */
const terminal = custom({
  id: "axe.terminal",
  title: "Terminal",
  icon: [{ box: [1.75, 2.75, 12.5, 10.5, 2] }, { path: "m4.75 6 2 2-2 2M8.5 10.25h2.75", round: true }],
  search: { hint: "A shell on this computer", words: "terminal shell console command line" },
  heading: (i) => (i.source === "local" ? "Local" : "Choose a shell"),
  views: ["nodes.list"],
  inputs: { type: "object", additionalProperties: false, properties: { source: { type: "string", enum: ["local", "node"] }, nodeId: { type: "string" } } },
  settings: NO_VALUES,
  defaults: {},
});

/** In the order search lists them. */
export const WIDGETS = [doc, blob, task, chat, browser, tasks, cost, runs, run, attention, services, fleet, goals, pulse, terminal] as const;

type Entry = (typeof WIDGETS)[number];
export type WidgetId = Entry["id"];
/** The widgets a client brings a component for. */
export type CustomWidgetId = Extract<Entry, { custom: true }>["id"];
/** What a client gives for each of them, so a new one is not forgotten: its component, or a word that only Desktop has it. */
export type CustomWidgets<Component> = Record<CustomWidgetId, Component | "desktop-only">;
/** The widgets made of blocks. */
export type DescribedWidgetId = Exclude<WidgetId, CustomWidgetId>;

const BY_ID = new Map<string, Widget>(WIDGETS.map((w) => [w.id, w]));

/** The built-in widget `id`; undefined for any other. */
export const widgetOf = (id: string): Widget | undefined => BY_ID.get(id);

/** The title of a frame whose content has given none: the item it shows, else the widget's name. */
export const widgetHeading = (id: string, inputs: Values): string => widgetOf(id)?.heading(inputs) ?? id;
