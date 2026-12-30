/**
 * The one way the window changes a bot (the side panel's menu, the chat's
 * title menu, Settings → Bots): nothing is sent without the connection or
 * kept for later, a second press while one is under way does nothing, and
 * what the server refused for good is remembered for this connection. Without
 * permission (403) that action is off with the reason; one the server does
 * not know is not shown again.
 */
import { noRoute, type HubAction } from "@axe-os/data-hub";
import { useToast } from "@axe-os/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Result } from "../shared/ipc";
import { useAxe } from "./api";
import { INITIAL, useConnection } from "./use-connection";

/** What a key may be allowed apart from the rest, in words. */
const MAY = {
  createBot: "make bots",
  renameBot: "rename bots",
  pauseBot: "pause bots",
  resumeBot: "resume bots",
  stopBot: "stop a run",
  resetBot: "reset a session",
  archiveBot: "archive bots",
  unarchiveBot: "bring bots back",
  runtime: "change a bot's runtime",
  nodes: "move bots",
  about: "change what a bot is",
  names: "change a bot's labels or repos",
  telegram: "change a bot's Telegram",
  telegramOwner: "reset the Telegram owner",
} as const;
export type BotRight = keyof typeof MAY;

/** Which of them an action needs. */
export function rightOf(a: HubAction): BotRight {
  if (a.type === "editBot") {
    const e = a.edit;
    if (e.agent !== undefined || e.backup !== undefined) return "runtime";
    if (e.node !== undefined || e.allow_nodes || e.disallow_nodes) return "nodes";
    return e.add_labels || e.remove_labels || e.repos ? "names" : "about";
  }
  if (a.type === "resetTelegramOwner") return "telegramOwner";
  if (a.type in MAY) return a.type as BotRight;
  return "telegram";
}

export const mayNot = (rights: Iterable<BotRight>) => {
  const all = [...rights].map((r) => MAY[r]);
  return `The key this app signed in with may not ${all.length > 1 ? `${all.slice(0, -1).join(", ")} or ${all[all.length - 1]}` : all[0]}.`;
};

/** Why the server refused, without its command hints. */
export function plainRefusal(error: string): string {
  if (/has no live run/i.test(error)) return "It is not running anything any more.";
  if (/live run|is running/i.test(error)) return "It is working right now. Stop it first, or try again when it is done.";
  if (/^webhook set/i.test(error)) return "Something else receives this Telegram bot's messages.";
  if (/different Telegram bot/i.test(error)) return "This token is for a different Telegram bot.";
  if (/^no bot |^bot \S+ not found/i.test(error)) return "This bot is not there any more.";
  return error[0] ? `${error[0].toUpperCase()}${error.slice(1)}` : "The server gave no reason.";
}

type Refused = { denied: ReadonlySet<BotRight>; gone: ReadonlySet<BotRight> };
const NONE: Refused = { denied: new Set(), gone: new Set() };
const refused = new Map<string, Refused>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
/** Forgets what was refused: `profile`'s, or all (tests). */
export function forgetRefusals(profile?: string) {
  if (profile === undefined) refused.clear();
  else if (!refused.delete(profile)) return;
  changed();
}

export type BotWrites = {
  /** No connection: every action is off. */
  offline: boolean;
  denied: ReadonlySet<BotRight>;
  gone: ReadonlySet<BotRight>;
  /** Whether an action can be pressed now. */
  can: (right: BotRight) => boolean;
  busy: (id: string) => boolean;
  /** Sends `action`; a refusal is thrown in plain words, for a dialog or a form to show beside what was asked. */
  send: <T = unknown>(action: HubAction) => Promise<T>;
  /** Sends `action` from a button of its own; `said` tells a success, a toast a refusal. Whether it went through. */
  run: (id: string, action: HubAction, said: (value: unknown) => string) => Promise<boolean>;
};

/** A refusal in plain words, with the server's own and its status. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly said: string,
  ) {
    super(message);
  }
}

export function useBotWrites(profile: string): BotWrites {
  const api = useAxe();
  const toast = useToast();
  const conn = useConnection();
  const offline = conn.status !== "connected";
  const { denied, gone } = useSyncExternalStore(subscribe, () => refused.get(profile) ?? NONE);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const going = useRef(new Set<string>());
  // Connected again: another key, or a newer server.
  const lost = useRef(false);
  useEffect(() => {
    if (conn === INITIAL) return;
    if (offline) lost.current = true;
    else if (lost.current) {
      lost.current = false;
      forgetRefusals(profile);
    }
  }, [conn, offline, profile]);
  const send = useCallback(
    async <T,>(action: HubAction): Promise<T> => {
      if (offline) throw new Refusal("The server is offline. Nothing was sent.", 0, "");
      const r = (await api.hubAction(action)) as Result<unknown>;
      if (r.ok) return r.value as T;
      const right = rightOf(action);
      // Refused for this name, not for every rename.
      if (r.status === 403 && /access is by name/.test(r.error)) throw new Refusal("That name would change who may reach what, so the server refused it. Pick another.", r.status, r.error);
      const old = r.status === 501 || noRoute(r);
      if (r.status === 403 || old) {
        const now = refused.get(profile) ?? NONE;
        refused.set(profile, r.status === 403 ? { ...now, denied: new Set(now.denied).add(right) } : { ...now, gone: new Set(now.gone).add(right) });
        changed();
      }
      throw new Refusal(r.status === 403 ? mayNot([right]) : old ? "This server is too old for that. Update it to use it here." : plainRefusal(r.error), r.status, r.error);
    },
    [api, offline, profile],
  );
  const run: BotWrites["run"] = async (id, action, said) => {
    if (going.current.has(id)) return false;
    going.current.add(id);
    setPending(new Set(going.current));
    try {
      toast.success(said(await send(action)));
      return true;
    } catch (e) {
      toast.error("That did not work", e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      going.current.delete(id);
      setPending(new Set(going.current));
    }
  };
  return { offline, denied, gone, can: (right) => !offline && !denied.has(right) && !gone.has(right), busy: (id) => pending.has(id), send, run };
}
