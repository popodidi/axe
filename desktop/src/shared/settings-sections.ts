/**
 * Settings' sections in rail order, the one list the dialog's rail, ⌘K, the
 * saved view state and remote control (`settings.open`) read.
 */

/** Per server: the inspected profile's. */
export const PROFILE_SECTIONS = [
  ["connection", "Connection"],
  ["bots", "Bots"],
  ["runtimes", "Runtimes"],
  ["node", "Local Node"],
  ["speech", "Speech-to-Text"],
  ["rules", "Notification Rules"],
] as const;
/** This Mac's. */
export const APP_SECTIONS = [
  ["general", "General"],
  ["remote", "Remote Control"],
  ["voice", "Voice"],
  ["notifications", "Notifications"],
  ["cli", "CLI"],
  ["privacy", "Privacy"],
  ["updates", "Updates"],
] as const;

/** A section in Settings (`settings-dialog.tsx`). */
export type SettingsSection = (typeof PROFILE_SECTIONS | typeof APP_SECTIONS)[number][0];

export const SETTINGS_SECTIONS: readonly (readonly [SettingsSection, string])[] = [...PROFILE_SECTIONS, ...APP_SECTIONS];
export const SECTION_TITLES = Object.fromEntries(SETTINGS_SECTIONS) as Record<SettingsSection, string>;

/** A page inside Settings → Runtimes; `node` is empty for the server's only one. */
export type RuntimesPage =
  | { k: "list" }
  | { k: "add" }
  | { k: "detail"; name: string; node: string; rename?: true }
  | { k: "login"; name: string; node: string }
  | { k: "switch"; name: string; node: string };

/** What of a bot has a page of its own. */
export const BOT_PARTS = [
  ["runtime", "Runtime"],
  ["backup", "Backup"],
  ["nodes", "Nodes"],
  ["identity", "Identity"],
  ["conduct", "Conduct"],
  ["labels", "Labels"],
  ["repos", "Repos"],
  ["telegram", "Telegram"],
] as const;
export type BotPart = (typeof BOT_PARTS)[number][0];

/** A page inside Settings → Bots. */
export type BotsPage = { k: "list" } | { k: "archived" } | { k: "new" } | { k: "detail"; name: string } | { k: "part"; name: string; part: BotPart };

/** Where in Settings to go: a section, and one of its pages. */
export type SettingsPage = { section: "runtimes"; page: RuntimesPage } | { section: "bots"; page: BotsPage };
