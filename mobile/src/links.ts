/** What a link in a message or an opened item names, and where it opens: the sheet, a chat, or the system's browser sheet. */
import { chatWith } from "@axe-os/api-types";
import { isBlobOrigin, parseAppLink, portalPath, widgetOf, type CustomWidgetId, type CustomWidgets, type DescribedWidgetId, type ParsedAppLink, type Values, type WidgetId } from "@axe-os/client-core";
import { router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { createContext } from "react";
import { Keyboard, Linking, Platform, type GestureResponderEvent } from "react-native";
import { openChat } from "./threads";
import { session } from "./session";

export type OverviewId = "axe.cost" | "axe.attention" | "axe.goals";

/** Inbox group context passed to an opened sheet or chat so its header can offer Unread and Archive. */
export type InboxItemRef = { group: string; title: string; upto: number };

/** What the sheet shows. `other` is what this version cannot. */
export type Item =
  | { kind: "task"; id: number }
  | { kind: "service"; name: string }
  | { kind: "routine"; id: number }
  | { kind: "notice"; eventId?: number }
  | { kind: "run"; source: "task" | "bot"; runId: number }
  | { kind: "doc"; path: string; version?: string }
  | { kind: "blob"; sha256: string; name?: string }
  /** A widget made of blocks; its id is its target too. */
  | { kind: "widget"; id: DescribedWidgetId }
  | { kind: "overview"; id: OverviewId; goal?: string }
  | { kind: "pulse" }
  /** A widget a bot made, by its id. */
  | { kind: "store"; id: string }
  | { kind: "other"; ref: string };

/**
 * Whether this build runs the widgets bots make. `EXPO_PUBLIC_STORE_WIDGETS=off`
 * builds one that does not: each is then offered on a Mac, as before.
 */
export const STORE_WIDGETS = process.env.EXPO_PUBLIC_STORE_WIDGETS !== "off";

const parseUrl = (url: string) => new URL(url);

export function parseLink(target: string): ParsedAppLink {
  const server = session.getState().server?.url ?? "";
  return parseAppLink(target, { parseUrl, serverHost: server ? new URL(server).host : undefined, isBlobHost: (url) => isBlobOrigin(url, server, parseUrl) });
}

/** A Markdown link names a built-in by reference, search by its id. */
const overviewRef = (target: string) => target.startsWith("widget:") && widgetOf(target.slice(7))?.overview ? target.slice(7) : null;

/** Whether a tap on it leads anywhere. */
export function leads(target: string): boolean {
  if (overviewRef(target)) return true;
  const l = parseLink(target);
  return l.kind !== "denied" && (l.kind !== "anchor" || l.hash !== "");
}

/** The widgets not made of blocks, each by what the sheet shows for it; a chat has a screen of its own. One without a line here does not compile. */
const CUSTOM: CustomWidgets<((b: Values) => Item) | "screen"> = {
  "axe.task": (b) => ({ kind: "task", id: Number(b.taskId) }),
  "axe.service": (b) => ({ kind: "service", name: String(b.name) }),
  "axe.routine": (b) => ({ kind: "routine", id: Number(b.routineId) }),
  "axe.run": (b) => ({ kind: "run", source: b.source === "bot" ? "bot" : "task", runId: Number(b.runId) }),
  "axe.doc": (b) => ({ kind: "doc", path: String(b.path), version: b.version as string | undefined }),
  "axe.blob": (b) => ({ kind: "blob", sha256: String(b.sha256), name: b.name as string | undefined }),
  "axe.chat": "screen",
  "axe.browser": "desktop-only",
  "axe.cost": () => ({ kind: "overview", id: "axe.cost" }),
  "axe.attention": () => ({ kind: "overview", id: "axe.attention" }),
  "axe.goals": () => ({ kind: "overview", id: "axe.goals" }),
  "axe.pulse": () => ({ kind: "pulse" }),
  "axe.terminal": "desktop-only",
};

/** Whether this app shows a built-in widget: every one made of blocks, and those it has its own view for. */
export const shows = (id: WidgetId): boolean => !widgetOf(id)?.custom || CUSTOM[id as CustomWidgetId] !== "desktop-only";

/** The item a target names; null for a chat, a web page and what may not open. */
export function itemOf(target: string): Item | null {
  if (target === "inbox:server") return { kind: "notice" };
  if (target.startsWith("inbox:server:")) {
    const id = Number(target.slice("inbox:server:".length));
    return { kind: "notice", eventId: Number.isSafeInteger(id) && id > 0 ? id : undefined };
  }
  if (target === "page:nodes" || target === "page:runtimes") return { kind: "widget", id: "axe.fleet" };
  target = overviewRef(target) ?? target;
  const named = widgetOf(target);
  if (named && !named.custom) return { kind: "widget", id: target as DescribedWidgetId };
  if (named?.overview) {
    const own = CUSTOM[target as CustomWidgetId];
    return typeof own === "function" ? own({}) : { kind: "other", ref: `widget:${target}` };
  }
  const l = parseLink(target);
  if (l.kind === "portal_ref" && l.ref.startsWith("goal:")) return { kind: "overview", id: "axe.goals", goal: l.ref.slice(5) };
  if (l.kind === "portal_ref") return { kind: "other", ref: l.ref };
  if (l.kind === "widget") return STORE_WIDGETS ? { kind: "store", id: l.id } : { kind: "other", ref: `widget:${l.id}` };
  if (l.kind !== "preset") return null;
  if (l.widgetId === "axe.browser") return { kind: "other", ref: `tunnel:${String(l.bindings.tunnelId)}` };
  const show = CUSTOM[l.widgetId];
  return typeof show === "function" ? show(l.bindings) : null;
}

/** A pin opens full screen, with the others in reach. */
export const openPin = (item: string) => {
  if (!again()) router.push({ pathname: "/pin", params: { item } });
};

/** The page of a bot: what it does, runs on and has going, and what can be done with it. */
export const openBot = (name: string) => {
  if (!again()) router.push({ pathname: "/bot/[name]", params: { name } });
};

export const openNewBot = () => {
  if (!again()) router.push("/new-bot");
};

const segments = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export const docTarget = (path: string, version?: string) => `/d/${segments(path)}${version ? `?version=${encodeURIComponent(version)}` : ""}`;
export const blobTarget = (sha256: string, name?: string) => `/b/${sha256}${name ? `/${encodeURIComponent(name)}` : ""}`;

/** The item's page on the server; what has none is copied as its reference, as on Desktop. An overview has neither. */
export function copyOf(item: Exclude<Item, { kind: "widget" | "overview" | "pulse" | "notice" }>): { label: "Copy link" | "Copy reference"; text: string };
export function copyOf(item: Item): { label: "Copy link" | "Copy reference"; text: string } | null;
export function copyOf(item: Item) {
  if (item.kind === "widget" || item.kind === "overview" || item.kind === "pulse" || item.kind === "notice") return null;
  const ref =
    item.kind === "other"
      ? item.ref
      : item.kind === "store"
        ? `widget:${item.id}`
        : item.kind === "blob"
          ? `blob:${item.sha256}`
          : item.kind === "run"
            ? `run:${item.source}/${item.runId}`
            : item.kind === "task"
              ? `task:${item.id}`
              : item.kind === "service"
                ? `service:${item.name}`
                : item.kind === "routine"
                  ? `routine:${item.id}`
                  : `doc:${item.path}`;
  const path = item.kind === "doc" ? docTarget(item.path, item.version) : portalPath(ref);
  const server = session.getState().server?.url;
  return path && server ? { label: "Copy link", text: server + path } : { label: "Copy reference", text: ref };
}

async function browse(url: string) {
  try {
    if (/^https?:/i.test(url)) await WebBrowser.openBrowserAsync(url);
    else await Linking.openURL(url);
  } catch {
    // No app on this phone opens it.
  }
}

/** The chat a target names: a chat, a thread, or a bot's own chat. */
async function chatOf(l: ParsedAppLink): Promise<{ id: number; parent?: number } | null> {
  if (l.kind === "bot") {
    const chats = session.hub.snapshot({ kind: "chats.summary" }).chats;
    const own = chatWith(chats, l.bot, session.getState().conn.principal);
    if (own) return { id: own.id };
    const made = await session.hub.action({ type: "pairChat", bot: l.bot });
    return made.ok ? { id: made.value.id } : null;
  }
  if (l.kind !== "preset" || l.widgetId !== "axe.chat") return null;
  const id = Number(l.bindings.chatId);
  return typeof l.bindings.threadId === "number" ? { id: l.bindings.threadId, parent: id } : { id };
}

/** How long the keyboard may take to go away. */
const KEYBOARD_MS = 600;

/**
 * Opens an item's sheet. On Android a sheet that comes up while the keyboard
 * still goes down is laid out for the room between them and stays that way:
 * its header ends up under the status bar, out of reach. So the keyboard goes first.
 */
export async function openSheet(to: string, view?: { config?: Record<string, unknown>; uiState?: Record<string, unknown> }, inbox?: InboxItemRef) {
  if (Platform.OS === "android" && Keyboard.isVisible()) {
    await new Promise<void>((done) => {
      const gone = Keyboard.addListener("keyboardDidHide", () => finish());
      const late = setTimeout(() => finish(), KEYBOARD_MS);
      const finish = () => {
        clearTimeout(late);
        gone.remove();
        done();
      };
      Keyboard.dismiss();
    });
  }
  router.push({
    pathname: "/open",
    params: {
      to,
      ...(view ? { view: JSON.stringify(view) } : {}),
      ...(inbox ? { inbox: JSON.stringify(inbox) } : {}),
    },
  });
}

/** Two quick taps open one sheet. */
const AGAIN_MS = 500;
let last = 0;
function again(): boolean {
  const now = Date.now();
  if (now - last < AGAIN_MS && now >= last) return true;
  last = now;
  return false;
}

/** Opens what a link names. Inside the sheet, `inside` takes an item, and leaves it for a chat. */
export async function follow(target: string, inside?: { push: (target: string) => void; toChat: (id: number, parent?: number) => void }) {
  const item = itemOf(target);
  const l = parseLink(target);
  if (!item && (l.kind === "denied" || l.kind === "anchor")) return;
  if (again()) return;
  if (l.kind === "external") return browse(l.url);
  if (item) return inside ? inside.push(target) : openSheet(target);
  const chat = await chatOf(l);
  if (chat) (inside?.toChat ?? openChat)(chat.id, chat.parent);
}

/** What holding a link does where it stands: in a chat, what holding its message does. */
export const Hold = createContext<((e: GestureResponderEvent) => void) | undefined>(undefined);

/** How a link opens from where it stands. */
export const Follow = createContext<(target: string) => void>((target) => void follow(target));
