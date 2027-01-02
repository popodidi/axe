/**
 * Every widget built into Axe, once. Each client takes its titles, icons,
 * search entries and content from this list: described widgets come as blocks
 * (blocks.ts), and for the `custom` ones the client brings a component.
 */
import { kindIcons, refIcons } from "@axe-os/tokens";
import { custom, NO_VALUES, type Values, type Widget } from "./widget";
import { TILE_SIZES } from "./widget-contract";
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
  icon: kindIcons.doc,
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
  icon: kindIcons.blob,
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
  icon: kindIcons.task,
  heading: (i) => `Task #${String(i.taskId ?? "")}`,
  views: ["task.detail", "task.events", "task.runs", "run.log", "run.meta"],
  inputs: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId: { type: "integer", minimum: 1 } } },
  settings: { type: "object", additionalProperties: false, properties: { tab: { type: "string", enum: ["spec", "artifacts", "events", "runs"] } } },
  defaults: { tab: "spec" },
});

/** One service: state, what happened, its bot's chat and the last 100 log lines. */
const service = custom({
  id: "axe.service",
  title: "Service",
  icon: refIcons.service,
  heading: (i) => String(i.name ?? "Service"),
  views: ["services.list", "service.logs", "nodes.list", "inbox.list"],
  inputs: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 128 } } },
  settings: NO_VALUES,
  defaults: {},
});

/** One routine: schedule, last runs, the task it is about and its bot's chat. */
const routine = custom({
  id: "axe.routine",
  title: "Routine",
  icon: refIcons.routine,
  heading: (i) => `Routine #${String(i.routineId ?? "")}`,
  views: ["routines.list", "routine.tasks", "inbox.list"],
  inputs: { type: "object", additionalProperties: false, required: ["routineId"], properties: { routineId: { type: "integer", minimum: 1 } } },
  settings: NO_VALUES,
  defaults: {},
});

const chat = custom({
  id: "axe.chat",
  title: "Chat",
  icon: kindIcons.chat,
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
  icon: [["circle", { cx: 8, cy: 8, r: 5.5 }], ["path", { d: "M2.75 8h10.5M8 2.5c1.5 1.5 2.25 3.4 2.25 5.5S9.5 12 8 13.5C6.5 12 5.75 10.1 5.75 8S6.5 4 8 2.5Z" }]],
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
  icon: kindIcons.cost,
  search: { hint: "Spend and usage", words: "cost & usage spend tokens stats" },
  overview: true,
  tileSizes: TILE_SIZES,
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
  icon: kindIcons.attention,
  search: { hint: "Escalations and asks", words: "attention escalations escalated asks inbox waiting queue" },
  overview: true,
  tileSizes: TILE_SIZES,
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
  icon: kindIcons.goals,
  search: { hint: "Goals and routines", words: "goals goal routines routine okr" },
  overview: true,
  tileSizes: TILE_SIZES,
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
  icon: kindIcons.pulse,
  search: { hint: "Live work across bots and nodes", words: "pulse live overview graph health status dashboard" },
  overview: true,
  tileSizes: TILE_SIZES,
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
  icon: kindIcons.terminal,
  search: { hint: "A shell on this computer", words: "terminal shell console command line" },
  heading: (i) => (i.source === "local" ? "Local" : "Choose a shell"),
  views: ["nodes.list"],
  inputs: { type: "object", additionalProperties: false, properties: { source: { type: "string", enum: ["local", "node"] }, nodeId: { type: "string" } } },
  settings: NO_VALUES,
  defaults: {},
});

/** In the order search lists them. */
export const WIDGETS = [doc, blob, task, service, routine, chat, browser, tasks, cost, runs, run, attention, services, fleet, goals, pulse, terminal] as const;

type Entry = (typeof WIDGETS)[number];
export type WidgetId = Entry["id"];
/** The widgets a client brings a component for. */
export type CustomWidgetId = Extract<Entry, { custom: true }>["id"];
/** What a client gives for each of them, so a new one is not forgotten: its component, or a word that only Desktop has it. */
export type CustomWidgets<Component> = Record<CustomWidgetId, Component | "desktop-only">;
/** The widgets search finds by name; they open with no inputs. */
export type NamedWidgetId = Extract<Entry, { search: object }>["id"];
/** The widgets made of blocks. */
export type DescribedWidgetId = Exclude<WidgetId, CustomWidgetId>;

const BY_ID = new Map<string, Widget>(WIDGETS.map((w) => [w.id, w]));

/** The built-in widget `id`; undefined for any other. */
export const widgetOf = (id: string): Widget | undefined => BY_ID.get(id);

/** The title of a frame whose content has given none: the item it shows, else the widget's name. */
export const widgetHeading = (id: string, inputs: Values): string => widgetOf(id)?.heading(inputs) ?? id;
