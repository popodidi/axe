/**
 * The bridge's connection state, plus local HUD route cleanup on
 * `chat_removed`. All server state (including `resync` refresh) is managed
 * directly in Main's `AxeDataHub`.
 */
import { useEffect, useState } from "react";
import type { ConnState } from "../shared/ipc";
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

export function useConnection(): ConnState {
  const api = useAxe();
  const hud = useHudStore();
  const [state, setState] = useState<ConnState>(INITIAL);
  useEffect(() => {
    let live = true;
    void api.getState().then((s) => live && setState(s));
    const offState = api.onState((s) => setState(s));
    const offEvent = api.onChatEvent((e) => {
      if (e.type === "chat_removed") {
        const s = hud.getState();
        if (s.threadId === e.chat_id) s.closeThread();
        if (s.chatId === e.chat_id) s.setChat(null);
      }
    });
    return () => {
      live = false;
      offState();
      offEvent();
    };
  }, [api, hud]);
  return state;
}
