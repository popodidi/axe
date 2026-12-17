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
  summary: "The companion's form: the Pill, the Card, Focus or docked at the side",
  schema: { enum: ["pill", "card", "focus", "side"] },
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
  summary: "Open search (⌘K), centered on the workspace",
  schema: { type: "object", properties: {}, additionalProperties: false },
});
