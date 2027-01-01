import type { Chat, ChatMessage, Pin } from "@axe-os/api-types";
import { isStoreWidgetId, parseRef, readGlance, rankInlineThreads, refView, rankSidebarThreads, STORE_WIDGETS_PREFIX, storeWidgetFromDoc, storeWidgetIdFromPath, storeWidgetManifestPath, THREAD_PAGE_SIZE, widgetMaker, widgetOf, type Glance, type StoreWidgetSummary } from "@axe-os/client-core";
import type { HubAction, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Keyboard, Platform } from "react-native";
import type { Attached } from "./attachments";
import { withChanges } from "./pins";
import { STORE_WIDGETS } from "./links";
import { session, type SessionState } from "./session";
import type { Press } from "./presses";
import type { Box, Quoted, Unsent } from "./writing";

export const useSession = (): SessionState => useSyncExternalStore(session.subscribe, session.getState);

/** Whether a server is there to show anything of; `leave` when the screen was open and it is gone. */
export function useSignedIn(leave: () => void): boolean {
  const { ready, server, conn } = useSession();
  const on = ready && !!server && conn.status !== "unauthorized";
  const go = useRef(leave);
  go.current = leave;
  useEffect(() => {
    if (ready && !on) go.current();
  }, [ready, on]);
  return on;
}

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

/** The pins with this phone's own changes; null while they are not known, and on a server that keeps none. */
export function usePins(inSight = true): { pins: readonly Pin[] | null; loading: boolean } {
  const view = useView({ kind: "pins.list" }, inSight);
  const changes = useSyncExternalStore(session.pins.subscribe, session.pins.changes);
  const kept = view?.pins ?? null;
  const pins = useMemo(() => kept && withChanges(kept, changes), [kept, changes]);
  return { pins, loading: !pins && (!view || view.status === "idle" || view.status === "loading") };
}

export type PinName = { title: string; /** Nothing on the server has this name any more. */ gone: boolean };

/** The built-in widget a pin shows, if it does. */
export const builtIn = (item: string) => {
  const ref = parseRef(item);
  return ref?.kind === "widget" ? widgetOf(ref.id) : undefined;
};

/** What each pin is called. */
export function usePinNames(pins: readonly Pin[] | null, inSight = true): (item: string) => PinName {
  const refs = useMemo(() => (pins ?? []).map((p) => p.item).filter((i) => !builtIn(i)), [pins]);
  const now = useView(refs.length ? { kind: "refs.batch", refs } : null, inSight)?.refs;
  // One more pin asks anew for all of them: until then the others keep their names.
  const [got, setGot] = useState(now);
  if (now && now !== got && Object.values(now).some(Boolean)) setGot(now);
  return useCallback(
    (item) => {
      const own = builtIn(item);
      if (own) return { title: own.short ?? own.title, gone: false };
      const v = refView(item, got?.[item] ?? undefined);
      return { title: v.status === "found" ? v.title : (item.split(/[:/]/).pop() ?? item), gone: v.status === "missing" };
    },
    [got],
  );
}

export type MadeWidget = StoreWidgetSummary & { /** Who made it, in a row: "Made by ledger". */ by: string };

/** Several hub views at once, live, by their keys. */
export function useViews<S extends ViewSpec>(specs: readonly S[], inSight: boolean): Record<string, ViewSnapshotFor<S>> {
  const keys = JSON.stringify(specs);
  const [got, setGot] = useState<Record<string, ViewSnapshotFor<S>>>({});
  const pauses = useRef<((paused: boolean) => void)[]>([]);
  useEffect(() => {
    const subs = (JSON.parse(keys) as S[]).map((spec) => {
      const key = JSON.stringify(spec);
      const sub = session.hub.subscribe(spec, (view) => setGot((all) => ({ ...all, [key]: view })));
      return { key, ...sub };
    });
    setGot(Object.fromEntries(subs.map((s) => [s.key, s.snapshot])));
    pauses.current = subs.map((s) => s.setPaused);
    return () => subs.forEach((s) => s.unsubscribe());
  }, [keys]);
  useEffect(() => pauses.current.forEach((pause) => pause(!inSight)), [keys, inSight]);
  return got;
}

const docOf = (path: string) => ({ kind: "doc.detail", path }) as const;

/** What the tile of each pinned widget a bot made shows; null: its icon and name. Each doc is read once, live while in sight. */
export function useGlances(pins: readonly Pin[] | null, inSight: boolean): (item: string) => Glance | null {
  const items = useMemo(
    () =>
      (pins ?? []).flatMap(({ item }) => {
        const ref = parseRef(item);
        return ref?.kind === "widget" && isStoreWidgetId(ref.id) ? [{ item, path: storeWidgetManifestPath(ref.id) }] : [];
      }),
    [pins],
  );
  const manifests = useViews(useMemo(() => items.map((i) => docOf(i.path)), [items]), inSight);
  const named = useMemo(
    () =>
      items.flatMap(({ item, path }) => {
        const m = manifests[JSON.stringify(docOf(path))];
        const glance = m && !m.refused && storeWidgetFromDoc(path, m.doc?.content, "", "")?.glance;
        return glance ? [{ item, glance }] : [];
      }),
    [items, manifests],
  );
  const docs = useViews(useMemo(() => [...new Set(named.map((n) => n.glance))].map(docOf), [named]), inSight);
  // A doc that says the same is the same, so its tile is not drawn again.
  const read = useRef(new Map<string, { content: string | undefined; glance: Glance | null }>());
  const all = useMemo(() => {
    const now: typeof read.current = new Map();
    const by = new Map<string, Glance | null>();
    for (const { item, glance: path } of named) {
      const d = docs[JSON.stringify(docOf(path))];
      const content = d && !d.refused ? d.doc?.content : undefined;
      const last = now.get(path) ?? read.current.get(path);
      const got = last && last.content === content ? last : { content, glance: readGlance(content) };
      now.set(path, got);
      by.set(item, got.glance);
    }
    read.current = now;
    return by;
  }, [named, docs]);
  return useCallback((item) => all.get(item) ?? null, [all]);
}

/** The widgets bots made for this server, by title, each with who made it. Read while `on`. */
export function useMadeWidgets(on: boolean, inSight = true): { widgets: MadeWidget[]; loading: boolean } {
  const asked = on && STORE_WIDGETS;
  const list = useView(useMemo(() => (asked ? ({ kind: "docs.list", prefix: STORE_WIDGETS_PREFIX } as const) : null), [asked]), inSight);
  const docs = useMemo(() => (list?.docs ?? []).filter((d) => storeWidgetIdFromPath(d.path)), [list]);
  const details = useViews(useMemo(() => docs.map((d) => ({ kind: "doc.detail", path: d.path }) as const), [docs]), inSight);
  const logs = useViews(useMemo(() => docs.map((d) => ({ kind: "doc.log", path: d.path }) as const), [docs]), inSight);
  return useMemo(() => {
    let loading = asked && (!list || list.status === "idle" || list.status === "loading");
    const widgets = docs.flatMap((d) => {
      const detail = details[JSON.stringify({ kind: "doc.detail", path: d.path })];
      if (!detail || detail.status === "idle" || detail.status === "loading") loading = true;
      const w = storeWidgetFromDoc(d.path, detail?.doc?.content, d.version, d.updated_at);
      const maker = widgetMaker(logs[JSON.stringify({ kind: "doc.log", path: d.path })]?.versions ?? []);
      return w ? [{ ...w, by: maker ? `Made by ${maker}` : "Widget" }] : [];
    });
    widgets.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    return { widgets, loading };
  }, [asked, list, docs, details, logs]);
}

/** The draft in a chat's message box. */
export const useDraft = (chat: Box): string => useSyncExternalStore(session.writing.subscribe, () => session.writing.draft(chat));

/** What goes with that draft, and whether it is sent once that is uploaded. */
export const useFiles = (chat: Box): Attached[] => useSyncExternalStore(session.attachments.subscribe, () => session.writing.files(chat));
export const useWaiting = (chat: Box): boolean => useSyncExternalStore(session.writing.subscribe, () => session.writing.waitingIn(chat));

/** Dictation into this message box, and what came of the last one. */
export function useDictation(chat: Box) {
  const { voice, note } = useSyncExternalStore(session.dictation.subscribe, session.dictation.getState);
  return { voice: voice?.box === chat ? voice : null, note: note?.box === chat ? note : null };
}

/** What the text in a chat's message box replies to. */
export const useReply = (chat: Box): Quoted | undefined => useSyncExternalStore(session.writing.subscribe, () => session.writing.replyIn(chat));

/** Whether the text in a chat's message box starts a new thread, and whether it does so right now. */
export const useThreadMode = (chat: Box): boolean => useSyncExternalStore(session.writing.subscribe, () => session.writing.threadIn(chat));
export const useStarting = (chat: Box): boolean => useSyncExternalStore(session.writing.subscribe, () => session.writing.startingIn(chat));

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
export const useUnsent = (chat: Box): Unsent[] => useSyncExternalStore(session.writing.subscribe, () => session.writing.unsentIn(chat));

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
  const [on, setOn] = useState(() => Keyboard.isVisible());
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
