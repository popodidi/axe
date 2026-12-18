/**
 * Dynamic Remote Control (`axe rc`) manifest for Canvas Workspace controls and
 * scoped screenshots (Phase 3 — `axe-desktop-canvas-v1.md` §6, §6.1, §6.2).
 *
 * Carried natively over the existing generic JSON relay (zero server or CLI
 * protocol changes). `workspace.screenshot` requires an explicit separate
 * `screenshot` capability grant on the RC lease.
 */
import { defineRc } from "./rc";

const POSITION_ENUM = ["right", "left", "up", "down", "bottom", "top", "replace", "auto"] as const;
const SPLIT_POSITION_ENUM = ["right", "left", "up", "down", "bottom", "top"] as const;

export const WORKSPACE_LAYOUT = defineRc({
  name: "workspace.layout",
  kind: "read",
  scope: "view",
  summary: "Current canvas split tree, mounted pane summaries (redacted URLs), focus, zoom, and readiness",
  schema: { type: "object" },
});

export const WORKSPACE_FOCUS = defineRc({
  name: "workspace.focus",
  kind: "write",
  scope: "view",
  summary: "Focused canvas paneId (or null)",
  schema: { type: ["string", "null"] },
});

export const WORKSPACE_ZOOM = defineRc({
  name: "workspace.zoom",
  kind: "write",
  scope: "view",
  summary: "Canvas-only zoomed paneId (or null to restore split layout)",
  schema: { type: ["string", "null"] },
});

export const WORKSPACE_PANE_OPEN = defineRc({
  name: "workspace.pane.open",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Open a bundled preset or store-hosted generated component on the canvas",
  schema: {
    type: "object",
    properties: {
      component: { type: "string", minLength: 1, maxLength: 64 },
      manifest: { type: "string", minLength: 1, maxLength: 512 },
      targetPaneId: { type: "string", minLength: 1, maxLength: 64 },
      position: { enum: [...POSITION_ENUM] },
      ratio: { type: "number", minimum: 0.15, maximum: 0.85 },
      bindings: { type: "object" },
      config: { type: "object" },
      focus: { type: "boolean" },
      waitReady: { type: "boolean" },
      timeoutMs: { type: "integer", minimum: 100, maximum: 5000 },
    },
    required: ["component"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_SPLIT = defineRc({
  name: "workspace.pane.split",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Split a target canvas pane in a chosen direction with a component",
  schema: {
    type: "object",
    properties: {
      targetPaneId: { type: "string", minLength: 1, maxLength: 64 },
      position: { enum: [...SPLIT_POSITION_ENUM] },
      component: { type: "string", minLength: 1, maxLength: 64 },
      manifest: { type: "string", minLength: 1, maxLength: 512 },
      ratio: { type: "number", minimum: 0.15, maximum: 0.85 },
      bindings: { type: "object" },
      config: { type: "object" },
      focus: { type: "boolean" },
      waitReady: { type: "boolean" },
      timeoutMs: { type: "integer", minimum: 100, maximum: 5000 },
    },
    required: ["position", "component"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_RESIZE = defineRc({
  name: "workspace.pane.resize",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Resize a canvas split node by splitId or enclosing paneId/axis",
  schema: {
    type: "object",
    properties: {
      splitId: { type: "string", minLength: 1, maxLength: 64 },
      paneId: { type: "string", minLength: 1, maxLength: 64 },
      axis: { enum: ["horizontal", "vertical"] },
      ratio: { type: "number", minimum: 0.15, maximum: 0.85 },
    },
    required: ["ratio"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_MOVE = defineRc({
  name: "workspace.pane.move",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Swap or move two mounted canvas panes by paneId",
  schema: {
    type: "object",
    properties: {
      paneId: { type: "string", minLength: 1, maxLength: 64 },
      targetPaneId: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["paneId", "targetPaneId"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_NAVIGATE = defineRc({
  name: "workspace.pane.navigate",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Navigate a pane to a new resource binding or browser history action",
  schema: {
    type: "object",
    properties: {
      paneId: { type: "string", minLength: 1, maxLength: 64 },
      url: { type: "string", minLength: 1, maxLength: 2048 },
      tunnelId: { type: "string", minLength: 1, maxLength: 128 },
      path: { type: "string", minLength: 1, maxLength: 512 },
      version: { type: "string", minLength: 1, maxLength: 128 },
      taskId: { type: "integer", minimum: 1 },
      sha256: { type: "string", minLength: 64, maxLength: 64 },
      chatId: { type: "integer", minimum: 1 },
      action: { enum: ["back", "forward", "reload", "stop"] },
      waitReady: { type: "boolean" },
      timeoutMs: { type: "integer", minimum: 100, maximum: 5000 },
    },
    required: ["paneId"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_CONFIGURE = defineRc({
  name: "workspace.pane.configure",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Live-patch or replace a pane's config/bindings (or remount on version/manifest change)",
  schema: {
    type: "object",
    properties: {
      paneId: { type: "string", minLength: 1, maxLength: 64 },
      mode: { enum: ["patch", "replace"] },
      ifConfigRev: { type: "integer", minimum: 1 },
      config: { type: "object" },
      bindings: { type: "object" },
      manifest: { type: "string", minLength: 1, maxLength: 512 },
      version: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["paneId"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_INSPECT = defineRc({
  name: "workspace.pane.inspect",
  action: true,
  kind: "read",
  scope: "view",
  summary: "Inspect a mounted pane's component manifest metadata, config, bindings, configRev, capabilities, and readiness",
  schema: {
    type: "object",
    properties: {
      paneId: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["paneId"],
    additionalProperties: false,
  },
});

export const WORKSPACE_PANE_CLOSE = defineRc({
  name: "workspace.pane.close",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Close a canvas pane (UI view only; never deletes underlying resources)",
  schema: {
    type: "object",
    properties: {
      paneId: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["paneId"],
    additionalProperties: false,
  },
});

export const WORKSPACE_BATCH = defineRc({
  name: "workspace.batch",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Apply 1-8 workspace operations atomically with $0..$7 pane back-references and a single Undo entry",
  schema: {
    type: "object",
    properties: {
      atomic: { type: "boolean" },
      ops: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: {
          type: "object",
          properties: {
            op: {
              enum: [
                "pane.open",
                "pane.split",
                "pane.resize",
                "pane.move",
                "pane.navigate",
                "pane.configure",
                "pane.close",
                "focus",
                "zoom",
              ],
            },
          },
          required: ["op"],
        },
      },
    },
    required: ["ops"],
    additionalProperties: false,
  },
});

export const WORKSPACE_SCREENSHOT = defineRc({
  name: "workspace.screenshot",
  action: true,
  kind: "read",
  scope: "view",
  capability: "screenshot",
  summary: "Capture a scoped screenshot (app, canvas, companion, or pane:<paneId>) to a private axe blob (requires explicit screenshot grant)",
  schema: {
    type: "object",
    properties: {
      target: { type: "string", minLength: 1, maxLength: 128 },
      format: { enum: ["png", "jpeg"] },
      scale: { enum: [1, 2] },
      maxWidth: { type: "integer", minimum: 16, maximum: 4096 },
      maxHeight: { type: "integer", minimum: 16, maximum: 4096 },
      waitReady: { type: "boolean" },
      timeoutMs: { type: "integer", minimum: 100, maximum: 5000 },
    },
    required: ["target"],
    additionalProperties: false,
  },
});
