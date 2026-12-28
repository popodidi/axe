/**
 * Bundled Axe widget presets (`axe.doc`, `axe.blob`, `axe.task`, `axe.chat`,
 * `axe.browser`, and the read-only overviews `axe.tasks`, `axe.cost`, `axe.runs`,
 * `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals` and `axe.pulse`), `axe.run` and `axe.terminal`, registered under the unified `canvas.widget.v1` contract,
 * plus the `ops-pulse` generated-widget contract fixture proving shared
 * schema validation without shipping generated execution before Phase 3.
 */
import { MAX_WEB_URL } from "../browser";
import { CANVAS_WIDGET_SCHEMA_VERSION, WidgetRegistry, type WidgetManifest } from "./contract";

export const AXE_DOC_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.doc",
  version: "1.0.0",
  source: "bundled",
  title: "Document",
  entry: { kind: "bundled", preset: "axe.doc" },
  sizing: { minWidth: 280, minHeight: 200, preferredRatio: 0.62 },
  requestedCapabilities: [
    { view: "doc.detail", access: "read" },
    { view: "doc.log", access: "read" },
    { view: "doc.comments", access: "read" },
  ],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", minLength: 1, maxLength: 512 },
      version: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  configSchema: {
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
};

export const AXE_BLOB_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.blob",
  version: "1.0.0",
  source: "bundled",
  title: "Blob",
  entry: { kind: "bundled", preset: "axe.blob" },
  sizing: { minWidth: 280, minHeight: 200, preferredRatio: 0.5 },
  requestedCapabilities: [{ view: "blob.meta", access: "read" }],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    required: ["sha256"],
    properties: {
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      name: { type: "string", maxLength: 255 },
    },
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      fitMode: { type: "string", enum: ["fit", "actual"] },
    },
  },
  defaults: { fitMode: "fit" },
};

export const AXE_TASK_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.task",
  version: "1.0.0",
  source: "bundled",
  title: "Task",
  entry: { kind: "bundled", preset: "axe.task" },
  sizing: { minWidth: 280, minHeight: 200, preferredRatio: 0.45 },
  requestedCapabilities: [
    { view: "task.detail", access: "read" },
    { view: "task.events", access: "read" },
    { view: "task.runs", access: "read" },
    { view: "run.log", access: "read" },
    { view: "run.meta", access: "read" },
  ],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    required: ["taskId"],
    properties: {
      taskId: { type: "integer", minimum: 1 },
    },
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      tab: { type: "string", enum: ["spec", "artifacts", "events", "runs"] },
    },
  },
  defaults: { tab: "spec" },
};

export const AXE_CHAT_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.chat",
  version: "1.0.0",
  source: "bundled",
  title: "Chat",
  entry: { kind: "bundled", preset: "axe.chat" },
  sizing: { minWidth: 280, minHeight: 200, preferredRatio: 0.48 },
  requestedCapabilities: [
    { view: "chats.summary", access: "read" },
    { view: "chat.messages", access: "read" },
    { view: "refs.batch", access: "read" },
  ],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    required: ["chatId"],
    properties: {
      chatId: { type: "integer", minimum: 1 },
      threadId: { type: "integer", minimum: 1 },
    },
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      showHeader: { type: "boolean" },
    },
  },
  defaults: { showHeader: true },
};

export const AXE_BROWSER_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.browser",
  version: "1.0.0",
  source: "bundled",
  title: "Browser",
  entry: { kind: "bundled", preset: "axe.browser" },
  sizing: { minWidth: 320, minHeight: 200, preferredRatio: 0.55 },
  requestedCapabilities: [{ view: "tunnels.detail", access: "read" }],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    oneOf: [{ required: ["url"] }, { required: ["tunnelId"] }],
    properties: {
      url: { type: "string", minLength: 1, maxLength: MAX_WEB_URL },
      tunnelId: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      zoomFactor: { type: "number", minimum: 0.5, maximum: 2.0 },
    },
  },
  defaults: { zoomFactor: 1 },
};

/** Task board (read-only): the task list with state counts, filters, search and sort. */
export const AXE_TASKS_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.tasks",
  version: "1.0.0",
  source: "bundled",
  title: "Tasks",
  entry: { kind: "bundled", preset: "axe.tasks" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [{ view: "tasks.list", access: "read" }],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      filter: { type: "string", enum: ["active", "escalated", "done", "all"] },
      owner: { type: "string", maxLength: 128 },
      label: { type: "string", maxLength: 128 },
      sort: { type: "string", enum: ["updated", "created", "id"] },
    },
  },
  defaults: { filter: "active", sort: "updated" },
};

/** Cost & usage (read-only): spend, a daily series and a breakdown over a time range. */
export const AXE_COST_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.cost",
  version: "1.0.0",
  source: "bundled",
  title: "Cost & Usage",
  entry: { kind: "bundled", preset: "axe.cost" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [{ view: "stats.cost", access: "read" }],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      range: { type: "string", enum: ["24h", "7d", "30d"] },
      breakdown: { type: "string", enum: ["model", "runtime", "bot"] },
    },
  },
  defaults: { range: "7d", breakdown: "model" },
};

/** Runs (read-only): task and bot runs in one feed, live ones first in time. */
export const AXE_RUNS_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.runs",
  version: "1.0.0",
  source: "bundled",
  title: "Runs",
  entry: { kind: "bundled", preset: "axe.runs" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [{ view: "runs.list", access: "read" }],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      filter: { type: "string", enum: ["all", "running", "failed"] },
      source: { type: "string", enum: ["all", "task", "bot"] },
    },
  },
  defaults: { filter: "all", source: "all" },
};

/** One run of a task or a bot (read-only), live or finished: `run:task/12`, `run:bot/34`. */
export const AXE_RUN_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.run",
  version: "1.0.0",
  source: "bundled",
  title: "Run",
  entry: { kind: "bundled", preset: "axe.run" },
  sizing: { minWidth: 280, minHeight: 200, preferredRatio: 0.5 },
  requestedCapabilities: [
    { view: "run.log", access: "read" },
    { view: "run.meta", access: "read" },
    { view: "runs.list", access: "read" },
    { view: "nodes.list", access: "read" },
    { view: "refs.batch", access: "read" },
  ],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    required: ["source", "runId"],
    properties: {
      source: { type: "string", enum: ["task", "bot"] },
      runId: { type: "integer", minimum: 1 },
    },
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      /** Opened from a chat: true moves on to the chat's next run, false once the reader went back to an older one. */
      follow: { type: "boolean" },
    },
  },
  defaults: {},
};

/** Attention (read-only): escalated tasks and unrated asks, what waits on the owner. */
export const AXE_ATTENTION_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.attention",
  version: "1.0.0",
  source: "bundled",
  title: "Attention",
  entry: { kind: "bundled", preset: "axe.attention" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [
    { view: "tasks.list", access: "read" },
    { view: "asks.list", access: "read" },
  ],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      since: { type: "string", enum: ["24h", "7d", "30d"] },
    },
  },
  defaults: { since: "7d" },
};

/** Services (read-only): long-running and scheduled services, their state, and a log tail per service. */
export const AXE_SERVICES_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.services",
  version: "1.0.0",
  source: "bundled",
  title: "Services",
  entry: { kind: "bundled", preset: "axe.services" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [
    { view: "services.list", access: "read" },
    { view: "service.logs", access: "read" },
    { view: "nodes.list", access: "read" },
  ],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      filter: { type: "string", enum: ["all", "daemon", "cron", "failing"] },
      node: { type: "string", maxLength: 128 },
    },
  },
  defaults: { filter: "all" },
};

/** Fleet (read-only): each node's state, load and runs, and the runtimes' login and health. */
export const AXE_FLEET_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.fleet",
  version: "1.0.0",
  source: "bundled",
  title: "Fleet",
  entry: { kind: "bundled", preset: "axe.fleet" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [
    { view: "nodes.list", access: "read" },
    { view: "node.metrics", access: "read" },
    { view: "runtimes.list", access: "read" },
  ],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: { type: "object", additionalProperties: false, properties: {} },
  defaults: {},
};

/** Goals (read-only): goals with their state, bots and budget, and the routines that create tasks. */
export const AXE_GOALS_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.goals",
  version: "1.0.0",
  source: "bundled",
  title: "Goals",
  entry: { kind: "bundled", preset: "axe.goals" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [
    { view: "goals.list", access: "read" },
    { view: "routines.list", access: "read" },
  ],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      tab: { type: "string", enum: ["goals", "routines"] },
      filter: { type: "string", enum: ["open", "all"] },
    },
  },
  defaults: { tab: "goals", filter: "open" },
};

/** Pulse (read-only): the live work across bots and nodes, with the instance's health, stats, tasks and automation. */
export const AXE_PULSE_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.pulse",
  version: "1.0.0",
  source: "bundled",
  title: "Pulse",
  entry: { kind: "bundled", preset: "axe.pulse" },
  sizing: { minWidth: 320, minHeight: 240, preferredRatio: 0.5 },
  requestedCapabilities: [
    { view: "tasks.list", access: "read" },
    { view: "task.detail", access: "read" },
    { view: "bots.list", access: "read" },
    { view: "nodes.list", access: "read" },
    { view: "node.metrics", access: "read" },
    { view: "runtimes.list", access: "read" },
    { view: "stats.cost", access: "read" },
    { view: "stats.history", access: "read" },
    { view: "stats.attention", access: "read" },
    { view: "services.list", access: "read" },
    { view: "routines.list", access: "read" },
  ],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      bot: { type: "string", maxLength: 128 },
      lens: { type: "string", enum: ["you", "runs"] },
    },
  },
  defaults: { lens: "you" },
};

/** Terminal: a shell on this computer or a node. Its bindings say where the shell runs, never what it runs. */
export const AXE_TERMINAL_MANIFEST: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "axe.terminal",
  version: "1.0.0",
  source: "bundled",
  title: "Terminal",
  entry: { kind: "bundled", preset: "axe.terminal" },
  sizing: { minWidth: 320, minHeight: 200, preferredRatio: 0.5 },
  requestedCapabilities: [{ view: "nodes.list", access: "read" }],
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: { source: { type: "string", enum: ["local", "node"] }, nodeId: { type: "string" } },
  },
  configSchema: { type: "object", additionalProperties: false, properties: {} },
  defaults: {},
};

export const BUNDLED_PRESETS: readonly WidgetManifest[] = [
  AXE_DOC_MANIFEST,
  AXE_BLOB_MANIFEST,
  AXE_TASK_MANIFEST,
  AXE_CHAT_MANIFEST,
  AXE_BROWSER_MANIFEST,
  AXE_TASKS_MANIFEST,
  AXE_COST_MANIFEST,
  AXE_RUNS_MANIFEST,
  AXE_RUN_MANIFEST,
  AXE_ATTENTION_MANIFEST,
  AXE_SERVICES_MANIFEST,
  AXE_FLEET_MANIFEST,
  AXE_GOALS_MANIFEST,
  AXE_PULSE_MANIFEST,
  AXE_TERMINAL_MANIFEST,
];

/**
 * Generated-widget contract fixture (schema validation proof only —
 * generated execution is intentionally not shipped in Phase 1).
 */
export const OPS_PULSE_CONTRACT_FIXTURE: WidgetManifest = {
  schemaVersion: CANVAS_WIDGET_SCHEMA_VERSION,
  id: "ops-pulse",
  version: "2.0.0",
  source: "store",
  title: "Ops Pulse",
  entry: {
    kind: "blob",
    ref: "blob:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  },
  sizing: { minWidth: 360, minHeight: 260, preferredRatio: 0.58 },
  requestedCapabilities: [
    { view: "stats.cost", access: "read" },
    { view: "stats.history", access: "read" },
    { view: "tasks.list", access: "read" },
  ],
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      since: { type: "string", enum: ["24h", "7d", "30d"] },
      breakdown: { type: "string", enum: ["model", "runtime"] },
      showEscalated: { type: "boolean" },
    },
  },
  bindingsSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      taskState: { type: "string", enum: ["escalated"] },
    },
  },
  defaults: { since: "7d", breakdown: "model", showEscalated: true },
};

export function createDefaultRegistry(): WidgetRegistry {
  const registry = new WidgetRegistry();
  for (const manifest of BUNDLED_PRESETS) {
    registry.registerBundled(manifest, manifest.id === "axe.browser" ? 3 : 1);
  }
  return registry;
}
