/**
 * The bridge's connection state, plus local HUD route cleanup on
 * `chat_removed`. All server state (including `resync` refresh) is managed
 * directly in Main's `AxeDataHub`.
 */
import { useEffect, useState } from "react";
import type { AxeApi, ConnState } from "../shared/ipc";
import { useAxe } from "./api";
import { useHudStore } from "./hud-store";

export const INITIAL: ConnState = {
  status: "connecting",
  host: "",
  principal: "owner",
  capabilities: [],
  serverVersion: "",
  serverProtocol: 0,
  minProtocol: 0,
  maxBlobBytes: null,
};

/**
 * Calls `set` with the connection state now and on every change. A change
 * pushed before the first answer is newer than it: the answer is dropped
 * (a refusal is the last push, so nothing would correct it).
 */
export function watchConnection(api: Pick<AxeApi, "getState" | "onState">, set: (s: ConnState) => void): () => void {
  let settled = false;
  const off = api.onState((s) => {
    settled = true;
    set(s);
  });
  void api.getState().then((s) => {
    if (!settled) set(s);
  });
  return () => {
    settled = true;
    off();
  };
}

export function useConnection(): ConnState {
  const api = useAxe();
  const hud = useHudStore();
  const [state, setState] = useState<ConnState>(INITIAL);
  useEffect(() => {
    const offState = watchConnection(api, setState);
    const offEvent = api.onChatEvent((e) => {
      if (e.type === "chat_removed") {
        const s = hud.getState();
        if (s.threadId === e.chat_id) s.closeThread();
        if (s.chatId === e.chat_id) s.setChat(null);
      }
    });
    return () => {
      offState();
      offEvent();
    };
  }, [api, hud]);
  return state;
}
