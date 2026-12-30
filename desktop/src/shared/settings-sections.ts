/**
 * Settings' sections in rail order, the one list the dialog's rail, ⌘K, the
 * saved view state and remote control (`settings.open`) read.
 */

/** Per server: the inspected profile's. */
export const PROFILE_SECTIONS = [
  ["connection", "Connection"],
  ["bots", "Bots"],
  ["nodes", "Nodes"],
  ["runtimes", "Runtimes"],
  ["routing", "Routing"],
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

/** What of a node has a page of its own. */
export const NODE_PARTS = [
  ["bots", "Bots"],
  ["runtimes", "Runtimes"],
  ["services", "Services"],
  ["speech", "Speech-to-text"],
  ["labels", "Labels"],
  ["logs", "Logs"],
] as const;
export type NodePart = (typeof NODE_PARTS)[number][0];

/** A page inside Settings → Nodes; an empty `node` is this Mac's. */
export type NodesPage =
  | { k: "list" }
  | { k: "add" }
  | { k: "detail"; node: string }
  | { k: "part"; node: string; part: NodePart }
  /** Its bots go to another node. */
  | { k: "move"; node: string }
  | { k: "key"; node: string };

/** A page inside Settings → Routing. */
export type RoutingPage =
  | { k: "list" }
  /** A new rule; `from`: the one it takes the place of; `rest`: the one for everything else. */
  | { k: "add"; from?: number; rest?: true }
  /** What a bot runs on, and why. */
  | { k: "bot"; name: string }
  | { k: "choice"; name: string; part: "runtime" | "backup" }
  /** What a task runs on, and why. */
  | { k: "check"; task?: number };

/** Where in Settings to go: a section, and one of its pages. */
export type SettingsPage = { section: "runtimes"; page: RuntimesPage } | { section: "bots"; page: BotsPage } | { section: "nodes"; page: NodesPage } | { section: "routing"; page: RoutingPage };

/** Sections that are pages of another one now: their names still lead there. */
const MOVED: Readonly<Record<string, SettingsPage>> = {
  node: { section: "nodes", page: { k: "detail", node: "" } },
  speech: { section: "nodes", page: { k: "part", node: "", part: "speech" } },
};
/** Every name a section can be asked for by. */
export const SECTION_NAMES: readonly string[] = [...SETTINGS_SECTIONS.map(([id]) => id), ...Object.keys(MOVED)];

/** Where a section's name leads; null: there is none by that name. */
export const placeOf = (name: string): { section: SettingsSection; page?: SettingsPage["page"] } | null =>
  Object.hasOwn(MOVED, name) ? MOVED[name]! : SETTINGS_SECTIONS.some(([id]) => id === name) ? { section: name as SettingsSection } : null;
