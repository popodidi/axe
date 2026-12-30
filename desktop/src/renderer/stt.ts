/**
 * Speech models in the renderer: this Mac's (voice input; Main re-reads
 * them when a download moves on, `onLocalStt`) and a node's (hosted in
 * Main's `AxeDataHub` via `useHubNodeStt`),
 * and the request to open Settings → Voice from the composer's voice menu
 * ("Manage models…").
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { AxeApi } from "../shared/ipc";
import { languageFor, type LocalStt } from "../shared/stt";
import { unwrap, useAxe } from "./api";
import { useHubNodeStt } from "./hub-client";
import { setVoicePrefs, voicePrefs } from "./voice-prefs";

type LocalSttSnapshot = {
  data: LocalStt | undefined;
  isError: boolean;
  error: Error | null;
};

class LocalSttStore {
  private snap: LocalSttSnapshot = { data: undefined, isError: false, error: null };
  private listeners = new Set<() => void>();
  private off: (() => void) | null = null;
  private fetched = false;

  constructor(private readonly api: AxeApi) {}

  getSnapshot = (): LocalSttSnapshot => this.snap;

  subscribe = (cb: () => void): (() => void) => {
    if (this.listeners.size === 0) {
      this.off = this.api.onLocalStt(() => void this.refresh());
      if (!this.fetched) {
        this.fetched = true;
        void this.refresh();
      }
    }
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0 && this.off) {
        this.off();
        this.off = null;
      }
    };
  };

  set(data: LocalStt): void {
    this.fetched = true;
    this.snap = { data, isError: false, error: null };
    for (const cb of this.listeners) cb();
  }

  async refresh(): Promise<void> {
    this.fetched = true;
    try {
      const data = await unwrap(this.api.getLocalStt());
      this.snap = { data, isError: false, error: null };
    } catch (e) {
      this.snap = { data: this.snap.data, isError: true, error: e instanceof Error ? e : new Error(String(e)) };
    }
    for (const cb of this.listeners) cb();
  }
}

const localStores = new WeakMap<AxeApi, LocalSttStore>();
function storeFor(api: AxeApi): LocalSttStore {
  let s = localStores.get(api);
  if (!s) {
    s = new LocalSttStore(api);
    localStores.set(api, s);
  }
  return s;
}

export function getLocalSttCached(api: AxeApi): LocalStt | undefined {
  return storeFor(api).getSnapshot().data;
}

export function setLocalSttCached(api: AxeApi, v: LocalStt): void {
  storeFor(api).set(v);
}

export function refreshLocalStt(api: AxeApi): Promise<void> {
  return storeFor(api).refresh();
}

export function useLocalStt() {
  const api = useAxe();
  const store = storeFor(api);
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const refetch = useCallback(() => store.refresh(), [store]);
  return { ...snap, refetch };
}

/** The user picks model `id` for voice input. */
export async function pickVoiceModel(api: AxeApi, s: LocalStt, id: string): Promise<void> {
  await unwrap(api.setAppSettings({ sttModel: id }));
  setVoicePrefs({ language: languageFor(s, id, voicePrefs().language) });
}

export function useNodeStt(node: string | null) {
  return useHubNodeStt(node);
}

// "Manage models…": the shell opens Settings on Voice.
const wanted = new Set<() => void>();
export function requestVoiceSettings() {
  wanted.forEach((f) => f());
}
export function useVoiceSettingsRequest(open: () => void) {
  useEffect(() => {
    wanted.add(open);
    return () => void wanted.delete(open);
  }, [open]);
}
