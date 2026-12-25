/**
 * The companion's remote-control surface (shared/rc.ts): its form, its
 * side and its docked width, and opening search. The renderer applies them
 * with the same store actions as the keys and buttons (hud-store.ts,
 * renderer/rc-ui.ts); the side and width are saved with the profile, as
 * Settings and the drag save them.
 */
import { SIDE_WIDTH } from "./profiles";
import { defineRc } from "./rc";

export const COMPANION_FORM = defineRc({
  name: "companion.form",
  kind: "write",
  scope: "view",
  summary: "The companion's form: hidden, full-area chat, or side chat",
  schema: { enum: ["hidden", "full", "side"] },
});

export const COMPANION_SIDE = defineRc({
  name: "companion.side",
  kind: "write",
  scope: "settings",
  summary: "The side the companion docks on (saved with the profile)",
  schema: { enum: ["left", "right"] },
});

export const COMPANION_WIDTH = defineRc({
  name: "companion.width",
  kind: "write",
  scope: "view",
  summary: "The docked companion's width in px (saved with the profile)",
  schema: { type: "integer", minimum: SIDE_WIDTH.min, maximum: SIDE_WIDTH.max },
});

export const SEARCH_OPEN = defineRc({
  name: "search.open",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Open search (⌘K), centered on the window",
  schema: { type: "object", properties: {}, additionalProperties: false },
});

export const COMPANION_MESSAGES = defineRc({
  name: "companion.messages",
  kind: "read",
  scope: "view",
  private: true,
  summary: "Summary of the visible chat in the companion (owner only)",
  schema: {
    type: "object",
    properties: {
      chatId: { type: ["integer", "null"] },
      threadId: { type: ["integer", "null"] },
    },
    additionalProperties: false,
  },
});

export const SETTINGS_THEME = defineRc({
  name: "settings.theme",
  kind: "write",
  scope: "settings",
  summary: "The app's color theme (system, dark or light)",
  schema: { enum: ["system", "dark", "light"] },
});

export const SETTINGS_APP_ICON = defineRc({
  name: "settings.appIcon",
  kind: "write",
  scope: "settings",
  summary: "The app's Dock icon on this Mac (light, dark, or auto to follow macOS)",
  schema: { enum: ["light", "dark", "auto"] },
});

export const PROFILE_ACTIVE = defineRc({
  name: "profile.active",
  kind: "read",
  scope: "view",
  summary: "The active profile name",
  schema: { type: ["string", "null"] },
});

export const UI_TOAST = defineRc({
  name: "ui.toast",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Show a short status toast in the window",
  schema: {
    type: "object",
    properties: { text: { type: "string", minLength: 1, maxLength: 200 } },
    required: ["text"],
    additionalProperties: false,
  },
});

export const RC_LEASES = defineRc({
  name: "rc.leases",
  kind: "read",
  scope: "view",
  summary: "Active remote-control bot leases on this Desktop",
  schema: {
    type: "array",
    items: {
      type: "object",
      properties: {
        run: { type: "integer" },
        bot: { type: "string" },
        state: { enum: ["pending", "watching", "driving", "paused", "ended"] },
        reason: { type: "string" },
        since: { type: "string" },
        changes: { type: "integer" },
      },
      required: ["run", "bot", "state", "reason", "since", "changes"],
    },
  },
});
