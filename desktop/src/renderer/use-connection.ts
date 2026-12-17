/**
 * The bridge's connection state, plus local HUD route cleanup on
 * `chat_removed` and React Query invalidation on `resync` (for remaining
 * non-hub queries until PR 2). Chat/message/thread state is updated directly
 * in Main's `AxeDataHub`.
 */
import { useQueryClient } from "@tanstack/react-query";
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
  const qc = useQueryClient();
  const hud = useHudStore();
  const [state, setState] = useState<ConnState>(INITIAL);
  useEffect(() => {
    let live = true;
    void api.getState().then((s) => live && setState(s));
    const offState = api.onState((s) => setState(s));
    const offEvent = api.onChatEvent((e) => {
      if (e.type === "resync") {
        void qc.invalidateQueries();
      } else if (e.type === "chat_removed") {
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
  }, [api, qc, hud]);
  return state;
}
