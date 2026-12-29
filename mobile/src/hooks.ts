import type { HubAction, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { session, type SessionState } from "./session";

export const useSession = (): SessionState => useSyncExternalStore(session.subscribe, session.getState);

/** One hub view, live; null without a spec and before its first snapshot. */
export function useView<S extends ViewSpec>(spec: S | null): ViewSnapshotFor<S> | null {
  const key = spec && JSON.stringify(spec);
  const [got, setGot] = useState<{ key: string; view: ViewSnapshotFor<S> } | null>(null);
  useEffect(() => {
    if (!key) return;
    const sub = session.hub.subscribe(JSON.parse(key) as S, (view) => setGot({ key, view }));
    setGot({ key, view: sub.snapshot });
    return sub.unsubscribe;
  }, [key]);
  return got && got.key === key ? got.view : null;
}

export const act = <A extends HubAction>(a: A) => session.hub.action(a);

/** The time now, for "5m" in lists: a new one every half minute while the app is in front. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    const s = AppState.addEventListener("change", (to) => to === "active" && setNow(Date.now()));
    return () => {
      clearInterval(t);
      s.remove();
    };
  }, []);
  return now;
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
