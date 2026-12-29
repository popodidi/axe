import type { HubAction, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Keyboard, Platform } from "react-native";
import { session, type SessionState } from "./session";
import type { Unsent } from "./writing";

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

/** A chat's messages on their way or not sent, oldest first. */
export const useUnsent = (chat: number): Unsent[] => useSyncExternalStore(session.writing.subscribe, () => session.writing.unsentIn(chat));

/** How many messages were not sent in these chats. */
export const useNotSent = (chats: number[]): number =>
  useSyncExternalStore(session.writing.subscribe, () => chats.reduce((n, c) => n + session.writing.unsentIn(c).filter((u) => u.state === "failed").length, 0));

/** The time now, for "5m" in lists: a new one every half minute, or `every`, while the app is in front. */
export function useNow(every = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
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
