import type { Chat, ChatMessage } from "@axe-os/api-types";
import { rankInlineThreads, rankSidebarThreads, THREAD_PAGE_SIZE } from "@axe-os/client-core";
import type { HubAction, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Keyboard, Platform } from "react-native";
import { session, type SessionState } from "./session";
import type { Press } from "./presses";
import type { Quoted, Unsent } from "./writing";

export const useSession = (): SessionState => useSyncExternalStore(session.subscribe, session.getState);

/** One hub view, live; null without a spec and before its first snapshot. Out of sight it keeps its data and asks for nothing. */
export function useView<S extends ViewSpec>(spec: S | null, inSight = true): ViewSnapshotFor<S> | null {
  const key = spec && JSON.stringify(spec);
  const [got, setGot] = useState<{ key: string; view: ViewSnapshotFor<S> } | null>(null);
  const pause = useRef<(paused: boolean) => void>(undefined);
  useEffect(() => {
    if (!key) return;
    const sub = session.hub.subscribe(JSON.parse(key) as S, (view) => setGot({ key, view }));
    setGot({ key, view: sub.snapshot });
    pause.current = sub.setPaused;
    return sub.unsubscribe;
  }, [key]);
  useEffect(() => pause.current?.(!inSight), [key, inSight]);
  return got && got.key === key ? got.view : null;
}

export const act = <A extends HubAction>(a: A) => session.hub.action(a);

/** The draft in a chat's message box. */
export const useDraft = (chat: number): string => useSyncExternalStore(session.writing.subscribe, () => session.writing.draft(chat));

/** What the text in a chat's message box replies to. */
export const useReply = (chat: number): Quoted | undefined => useSyncExternalStore(session.writing.subscribe, () => session.writing.replyIn(chat));

/** The press made on this phone of a message's buttons. */
export const usePress = (m: ChatMessage): Press | undefined => useSyncExternalStore(session.presses.subscribe, () => session.presses.of(m));

/** The few threads a chat shows under it; `known`: those already loaded. Null loads none. */
export function useInlineThreads(parent: number | null, known: Chat[]): Chat[] {
  const view = useView(parent === null ? null : { kind: "chat.threads", parentChatId: parent, limit: 12 });
  return useMemo(() => {
    if (parent === null) return [];
    const byId = new Map(known.map((t) => [t.id, t]));
    for (const t of view?.chats ?? []) byId.set(t.id, t);
    return rankInlineThreads([...byId.values()], parent);
  }, [known, view, parent]);
}

/** A typed filter goes to the server once typing rests this long. */
const TYPING_MS = 200;

/** All threads of a chat that match, a page at a time. The last list stays, filtered here, while the next one loads. */
export function useAllThreads(parent: number, query: string, archived: boolean) {
  const typed = query.trim();
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setAsked(typed), typed ? TYPING_MS : 0);
    return () => clearTimeout(t);
  }, [typed]);
  const spec = { parentChatId: parent, ...(asked ? { q: asked } : {}), ...(archived ? { archived: true } : {}), limit: THREAD_PAGE_SIZE };
  const view = useView({ kind: "chat.threads", ...spec });
  const settled = view?.status === "ready" || view?.status === "error" ? view : null;
  const [last, setLast] = useState(settled);
  if (settled && settled !== last) setLast(settled);
  const shown = settled ?? last;
  const threads = useMemo(() => rankSidebarThreads(shown?.chats ?? [], parent, { query, includeArchived: archived }), [shown, parent, query, archived]);
  const more = () => {
    if (settled?.next && !settled.loadingMore) void act({ type: "loadMoreThreads", ...spec });
  };
  return { threads, more, next: !!settled?.next, loading: !settled || typed !== asked, loadingMore: !!settled?.loadingMore, error: settled?.error ?? null };
}

/** A chat's messages on their way or not sent, oldest first. */
export const useUnsent = (chat: number): Unsent[] => useSyncExternalStore(session.writing.subscribe, () => session.writing.unsentIn(chat));

/** How many messages were not sent in these chats. */
export const useNotSent = (chats: number[]): number =>
  useSyncExternalStore(session.writing.subscribe, () => chats.reduce((n, c) => n + session.writing.unsentIn(c).filter((u) => u.state === "failed").length, 0));

/** The time now, for "5m" in lists: a new one every half minute, or `every`, while the app is in front; `null` leaves it. */
export function useNow(every: number | null = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (every === null) return;
    const t = setInterval(() => setNow(Date.now()), every);
    const s = AppState.addEventListener("change", (to) => to === "active" && setNow(Date.now()));
    return () => {
      clearInterval(t);
      s.remove();
    };
  }, [every]);
  return now;
}

/** The keyboard is on the screen, or on its way there where the system tells. */
export function useKeyboardShown(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const subs = [Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () => setOn(true)), Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () => setOn(false))];
    return () => subs.forEach((s) => s.remove());
  }, []);
  return on;
}

/** The app is in front. */
export function useAttended(): boolean {
  const [on, setOn] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const s = AppState.addEventListener("change", (to) => setOn(to === "active"));
    return () => s.remove();
  }, []);
  return on;
}
