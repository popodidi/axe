/** The saved view state (`renderer/ui-state.ts`) a new profile begins with:
 * full chat, its list closed until there is a second chat to pick. */
export const FRESH_UI_STATE = {
  version: 1,
  companion: { form: "full", lastExpanded: "full", chatId: null, threadId: null, threadFocus: false, railCollapsed: true, fresh: true },
  settingsSection: null,
} as const;
