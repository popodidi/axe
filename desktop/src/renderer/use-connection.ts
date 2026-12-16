/** The bridge's connection state, and the chat events applied to the
 * query cache as they arrive. */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ConnState } from "../shared/ipc";
import { useAxe } from "./api";
import { applyEvent } from "./chat-data";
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
  const me = useRef(state.principal);
  useEffect(() => {
    me.current = state.principal;
  }, [state.principal]);
  useEffect(() => {
    let live = true;
    void api.getState().then((s) => live && setState(s));
    const offState = api.onState((s) => setState(s));
    const offEvent = api.onChatEvent((e) => {
      const { chatId, threadId, mode } = hud.getState();
      const viewing = mode === "collapsed" ? [] : [chatId, threadId].filter((x): x is number => x !== null);
      applyEvent(qc, e, me.current, viewing);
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
  }, [api, qc, hud]);
  return state;
}
