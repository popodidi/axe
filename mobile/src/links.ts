/** What a link in a message or an opened item names, and where it opens: the sheet, a chat, or the system's browser sheet. */
import { chatWith } from "@axe-os/api-types";
import { isBlobOrigin, parseAppLink, portalPath, type ParsedAppLink } from "@axe-os/client-core";
import { router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { createContext } from "react";
import { Linking, type GestureResponderEvent } from "react-native";
import { openChat } from "./threads";
import { session } from "./session";

/** What the sheet shows. `other` is what this version cannot. */
export type Item =
  | { kind: "task"; id: number }
  | { kind: "run"; source: "task" | "bot"; runId: number }
  | { kind: "doc"; path: string; version?: string }
  | { kind: "blob"; sha256: string; name?: string }
  | { kind: "other"; ref: string };

const parseUrl = (url: string) => new URL(url);

export function parseLink(target: string): ParsedAppLink {
  const server = session.getState().server?.url ?? "";
  return parseAppLink(target, { parseUrl, serverHost: server ? new URL(server).host : undefined, isBlobHost: (url) => isBlobOrigin(url, server, parseUrl) });
}

/** Whether a tap on it leads anywhere. */
export function leads(target: string): boolean {
  const l = parseLink(target);
  return l.kind !== "denied" && (l.kind !== "anchor" || l.hash !== "");
}

/** The item a target names; null for a chat, a web page and what may not open. */
export function itemOf(target: string): Item | null {
  const l = parseLink(target);
  if (l.kind === "portal_ref") return { kind: "other", ref: l.ref };
  if (l.kind === "widget") return { kind: "other", ref: `widget:${l.id}` };
  if (l.kind !== "preset") return null;
  const b = l.bindings;
  switch (l.widgetId) {
    case "axe.task":
      return { kind: "task", id: Number(b.taskId) };
    case "axe.run":
      return { kind: "run", source: b.source === "bot" ? "bot" : "task", runId: Number(b.runId) };
    case "axe.doc":
      return { kind: "doc", path: String(b.path), version: b.version as string | undefined };
    case "axe.blob":
      return { kind: "blob", sha256: String(b.sha256), name: b.name as string | undefined };
    case "axe.browser":
      return { kind: "other", ref: `tunnel:${String(b.tunnelId)}` };
    default:
      return null;
  }
}

const segments = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export const docTarget = (path: string, version?: string) => `/d/${segments(path)}${version ? `?version=${encodeURIComponent(version)}` : ""}`;
export const blobTarget = (sha256: string, name?: string) => `/b/${sha256}${name ? `/${encodeURIComponent(name)}` : ""}`;

/** The item's page on the server; what has none is copied as its reference, as on Desktop. */
export function copyOf(item: Item): { label: "Copy link" | "Copy reference"; text: string } {
  const ref = item.kind === "other" ? item.ref : item.kind === "blob" ? `blob:${item.sha256}` : item.kind === "run" ? `run:${item.source}/${item.runId}` : item.kind === "task" ? `task:${item.id}` : `doc:${item.path}`;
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

/** Two quick taps open one sheet. */
const AGAIN_MS = 500;
let last = 0;

/** Opens what a link names. Inside the sheet, `inside` takes an item, and leaves it for a chat. */
export async function follow(target: string, inside?: { push: (target: string) => void; toChat: (id: number, parent?: number) => void }) {
  const l = parseLink(target);
  if (l.kind === "denied" || l.kind === "anchor") return;
  const now = Date.now();
  if (now - last < AGAIN_MS && now >= last) return;
  last = now;
  if (l.kind === "external") return browse(l.url);
  if (itemOf(target)) return inside ? inside.push(target) : router.push({ pathname: "/open", params: { to: target } });
  const chat = await chatOf(l);
  if (chat) (inside?.toChat ?? openChat)(chat.id, chat.parent);
}

/** What holding a link does where it stands: in a chat, what holding its message does. */
export const Hold = createContext<((e: GestureResponderEvent) => void) | undefined>(undefined);

/** How a link opens from where it stands. */
export const Follow = createContext<(target: string) => void>((target) => void follow(target));
