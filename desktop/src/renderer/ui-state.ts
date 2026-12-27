/**
 * Durable view state of the window, one entry per profile, kept by Main's
 * `ProfileStateStore` (`ui-state.json`) so a reload (⌘R) and a relaunch come
 * back as they were. The canvas has its own entry (`workspaces.json`,
 * `workspace-store.ts` `serialize`/`hydrate`); the companion's side and widths
 * live in the profile (`profiles.json` `client`).
 *
 * Persisted (schema `UI_STATE_VERSION`):
 * - `companion.form` and `lastExpanded`: Side / Full / Hidden (⌘⇧B, ⌘B);
 * - `companion.chatId` and `threadId`: the open chat and thread (a thread
 *   only with its chat; a draft thread is never stored);
 * - `companion.threadFocus`: the open thread fills the Full chat area (only
 *   with a stored thread; missing in older saves reads as false);
 * - `companion.railCollapsed`: the Full chat list collapsed;
 * - `companion.fresh`: a new profile with only its first chat (Main seeds it,
 *   `shared/fresh-ui-state.ts`; stored only while true);
 * - `tour`: how far the tour is (`tour.ts`), always stopped: its permission is
 *   gone after a restart, so the owner continues it;
 * - `settingsSection`: the Settings section shown last (Settings itself
 *   opens closed).
 *
 * Never persisted: open layers (preview, ⌘K and its split intent, the title
 * popover, the narrow chat list overlay, a reply, a recording), drag state
 * and remote control prompts.
 *
 * `parseUiState` returns null for missing, corrupt or other-version data (the
 * store keeps its defaults) and falls back per field otherwise. A stored chat
 * or thread that no longer exists is dropped by the companion once the chat
 * list loads (`components/hud.tsx`).
 */
import { SETTINGS_SECTIONS, type SettingsSection } from "../shared/settings-sections";
import type { ExpandedForm, Form, HudState } from "./hud-store";
import { parseTour, type Tour } from "./tour";

export const UI_STATE_VERSION = 1;

export type UiState = {
  companion: {
    form: Form;
    lastExpanded: ExpandedForm;
    chatId: number | null;
    threadId: number | null;
    threadFocus: boolean;
    railCollapsed: boolean;
    fresh: boolean;
  };
  settingsSection: SettingsSection | null;
  tour: Tour | null;
};

export type PersistedUiState = { version: typeof UI_STATE_VERSION } & Omit<UiState, "companion" | "tour"> & { tour?: Tour } & { companion: Omit<UiState["companion"], "fresh"> & { fresh?: true } };

const SECTIONS: ReadonlySet<string> = new Set(SETTINGS_SECTIONS.map(([section]) => section));

const id = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);

/** The persisted part of the companion store and the Settings section. */
export function pickUiState(s: HudState, settingsSection: SettingsSection | null): PersistedUiState {
  const chatId = id(s.chatId);
  const threadId = chatId !== null && s.threadDraft === null ? id(s.threadId) : null;
  return {
    version: UI_STATE_VERSION,
    companion: {
      form: s.form,
      lastExpanded: s.lastExpanded,
      chatId,
      threadId,
      threadFocus: threadId !== null && s.threadFocus,
      railCollapsed: s.railCollapsed,
      ...(s.fresh ? { fresh: true as const } : {}),
    },
    settingsSection,
    ...(s.tour ? { tour: s.tour } : {}),
  };
}

/** Saved state, or null (keep the defaults) when missing, corrupt or another version. */
export function parseUiState(raw: unknown): UiState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== UI_STATE_VERSION) return null;
  const c = r.companion && typeof r.companion === "object" && !Array.isArray(r.companion) ? (r.companion as Record<string, unknown>) : {};
  const form: Form = c.form === "hidden" || c.form === "full" || c.form === "side" ? c.form : "side";
  const lastExpanded: ExpandedForm =
    c.lastExpanded === "full" || c.lastExpanded === "side" ? c.lastExpanded : form === "hidden" ? "side" : form;
  const chatId = id(c.chatId);
  const threadId = chatId === null ? null : id(c.threadId);
  return {
    companion: {
      form,
      lastExpanded,
      chatId,
      threadId,
      threadFocus: threadId !== null && c.threadFocus === true,
      railCollapsed: c.railCollapsed === true,
      fresh: c.fresh === true,
    },
    settingsSection: typeof r.settingsSection === "string" && SECTIONS.has(r.settingsSection) ? (r.settingsSection as SettingsSection) : null,
    tour: parseTour(r.tour),
  };
}

/** The store patch that applies saved companion state. */
export function companionPatch(s: UiState): Partial<HudState> {
  return { ...s.companion, threadDraft: null, tour: s.tour };
}
