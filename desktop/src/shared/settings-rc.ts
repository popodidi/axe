/**
 * Settings over remote control (shared/rc.ts): opening it on a section, and
 * the two notification panels' controls. `settings.rules.*` is Profile →
 * Notification Rules (the active profile's server, renderer/notification-rules.ts);
 * `settings.notifications.*` is Axe → Notifications (this Mac's settings.json).
 *
 * Voice and update settings are in app-rc.ts, the theme and the app icon in
 * companion-rc.ts. Connection, keys, the local node, the CLI, web link destination, privacy,
 * installing an update and remote control's own permissions have no path:
 * they are the owner's alone (commands.ts says why).
 */
import { DELAYS, muteUntil, type RuleSettings } from "./notify-rules";
import type { NotificationPrefs } from "./profiles";
import { defineRc, type JsonSchema } from "./rc";
import { placeOf, SECTION_NAMES, SECTION_TITLES, SETTINGS_SECTIONS } from "./settings-sections";

export const RULES = "settings.rules.";
export const PREFS = "settings.notifications.";

const sections = SETTINGS_SECTIONS.map(([section]) => section);

export const SETTINGS_OPEN = defineRc({
  name: "settings.open",
  action: true,
  kind: "write",
  scope: "view",
  summary: `Open Settings on a section (section=${sections.join("|")}; node and speech are pages of nodes)`,
  schema: {
    type: "object",
    properties: { section: { enum: [...SECTION_NAMES] } },
    required: ["section"],
    additionalProperties: false,
  },
});

export const SETTINGS_CLOSE = defineRc({
  name: "settings.close",
  action: true,
  kind: "write",
  scope: "view",
  summary: "Close Settings (refused while the owner has unsaved edits there)",
  schema: { type: "object", properties: {}, additionalProperties: false },
});

const LEVELS = { default: "Default", all: "All", mentions: "@ Mentions", mute: "Off" };
const ON_OFF: JsonSchema = { type: "boolean" };
const onOff = (what: string) => (v: unknown) => `turned ${what} ${v ? "on" : "off"}`;
const level = (v: unknown) => LEVELS[v as keyof typeof LEVELS] ?? String(v);

/** One setting: its schema, what it is, and a change to it as the owner reads it ("cos turned done task notifications off"). */
type Setting = { schema: JsonSchema; summary: string; text: (value: unknown) => string };

const RULE_PATHS: Record<keyof RuleSettings, Setting> = {
  chats: {
    schema: { enum: ["all", "mentions", "mute"] },
    summary: "Notification Rules: bot messages in every chat",
    text: (v) => `set notifications for every chat to ${level(v)}`,
  },
  botChats: { schema: ON_OFF, summary: "Notification Rules: chats between bots", text: onOff("bot-to-bot chat notifications") },
  bots: {
    schema: { type: "object", minProperties: 1, maxProperties: 200, additionalProperties: { enum: ["default", "all", "mentions", "mute"] } },
    summary: 'Notification Rules per bot, as {"<bot>":"default|all|mentions|mute"}; a change names only the bots it changes',
    text: (v) =>
      `set notifications ${Object.entries(v as RuleSettings["bots"])
        .map(([bot, l]) => `from ${bot} to ${l === "mute" ? "Mute" : level(l)}`)
        .join(", ")}`,
  },
  escalations: { schema: ON_OFF, summary: "Notification Rules: escalations and decisions", text: onOff("escalation notifications") },
  doneTasks: { schema: ON_OFF, summary: "Notification Rules: every done task", text: onOff("done task notifications") },
  newTasks: { schema: ON_OFF, summary: "Notification Rules: every new task", text: onOff("new task notifications") },
  serviceFailures: { schema: ON_OFF, summary: "Notification Rules: service failures", text: onOff("service failure notifications") },
  routineFailures: { schema: ON_OFF, summary: "Notification Rules: routine failures", text: onOff("routine failure notifications") },
  axe: { schema: ON_OFF, summary: "Delivery in Axe, on every Mac with this profile", text: onOff("notifications in Axe") },
  serverNotices: {
    schema: { enum: ["desktop", "telegram", "both"] },
    summary: "Where the server sends node, runtime and access notices",
    text: (v) => `set server notices to ${v === "both" ? "Axe Desktop and Telegram" : v === "desktop" ? "Axe Desktop" : "Telegram"}`,
  },
  telegram: { schema: ON_OFF, summary: "Delivery to Telegram when still unread", text: onOff("the Telegram fallback") },
  telegramBot: {
    schema: { type: "string", minLength: 1, maxLength: 64 },
    summary: "The bot the Telegram fallback sends through",
    text: (v) => `set the Telegram fallback to send through ${String(v)}`,
  },
  telegramDelay: {
    schema: { enum: DELAYS.map(([seconds]) => seconds) },
    summary: "Seconds a notification stays unread before Telegram sends it",
    text: (v) => `set the Telegram fallback to send ${(DELAYS.find(([s]) => s === v)?.[1] ?? `after ${String(v)} s`).toLowerCase()}`,
  },
};

type PrefSettings = Pick<NotificationPrefs, "sound" | "quietWhenViewing" | "preview" | "badge"> & {
  /** `off`, or when the mute ends (ISO 8601); set as `hour`, `tomorrow` or `off`. */
  mute: string;
};

const PREF_PATHS: Record<keyof PrefSettings, Setting> = {
  sound: {
    schema: { enum: ["silent", "subtle"] },
    summary: "Notification sound on this Mac",
    text: (v) => `set the notification sound to ${v === "subtle" ? "Subtle" : "Silent"}`,
  },
  quietWhenViewing: { schema: ON_OFF, summary: "No banner on this Mac for the chat the window shows", text: onOff("quiet when viewing the chat") },
  preview: { schema: ON_OFF, summary: "Message text in this Mac's chat banners", text: onOff("message previews") },
  badge: { schema: ON_OFF, summary: "Unread count in this Mac's Dock and menu bar", text: onOff("the unread count") },
  mute: {
    schema: { enum: ["hour", "tomorrow", "off"] },
    summary: "Mute this Mac for an hour or until 08:00 tomorrow; reads as off or the time it ends",
    text: (v) => (v === "off" ? "unmuted this Mac" : `muted this Mac until ${new Date(v as string).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`),
  },
};

const settings = new Map<string, Setting>([
  ...Object.entries(RULE_PATHS).map(([k, s]) => [`${RULES}${k}`, s] as const),
  ...Object.entries(PREF_PATHS).map(([k, s]) => [`${PREFS}${k}`, s] as const),
]);
for (const [name, { schema, summary }] of settings) defineRc({ name, kind: "write", scope: "settings", summary, schema });

/** A change to a notification setting in words, with its new value; null for any other path. */
export const settingText = (path: string, value: unknown): string | null => settings.get(path)?.text(value) ?? null;

/** What an action on Settings did, in words; null for any other action. */
export function settingsActionText(name: string, args?: Record<string, unknown>): string | null {
  if (name === SETTINGS_OPEN.name) {
    const at = placeOf(String(args?.section));
    return `opened Settings${at ? ` on ${SECTION_TITLES[at.section]}` : ""}`;
  }
  return name === SETTINGS_CLOSE.name ? "closed Settings" : null;
}

/** This Mac's notification settings by path. */
export function readPref(path: string, prefs: NotificationPrefs, now: number): unknown {
  const key = path.slice(PREFS.length) as keyof PrefSettings;
  if (key !== "mute") return prefs[key];
  return prefs.mutedUntil && prefs.mutedUntil > now ? new Date(prefs.mutedUntil).toISOString() : "off";
}

/** The stored change for a path's new value; an ISO time (Undo) puts back an earlier mute. */
export function prefPatch(path: string, value: unknown, now: number): Partial<NotificationPrefs> {
  const key = path.slice(PREFS.length) as keyof PrefSettings;
  if (key !== "mute") return { [key]: value };
  if (value === "off") return { mutedUntil: null };
  return { mutedUntil: value === "hour" || value === "tomorrow" ? muteUntil(value, now) : Date.parse(value as string) };
}
