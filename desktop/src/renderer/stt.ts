/**
 * Speech models in the renderer: this Mac's (voice input; Main re-reads
 * them when a download moves on, `onLocalStt`) and a node's (polled while it
 * downloads), and the request to open Settings → Voice from the composer's
 * voice menu ("Manage models…").
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { SttView } from "../shared/stt";
import { unwrap, useAxe } from "./api";

export const LOCAL_STT_KEY = ["stt", "local"] as const;
export const nodeSttKey = (node: string) => ["stt", "node", node] as const;
/** How often a node's download progress is read. */
export const NODE_POLL_MS = 1000;

export function useLocalStt() {
  const api = useAxe();
  const qc = useQueryClient();
  useEffect(() => api.onLocalStt(() => void qc.invalidateQueries({ queryKey: LOCAL_STT_KEY })), [api, qc]);
  return useQuery({ queryKey: LOCAL_STT_KEY, queryFn: () => unwrap(api.getLocalStt()), retry: false });
}

const downloading = (v: SttView | undefined) => !!v?.models.some((m) => m.status === "downloading");

export function useNodeStt(node: string | null) {
  const api = useAxe();
  return useQuery({
    queryKey: nodeSttKey(node ?? ""),
    queryFn: () => unwrap(api.getNodeStt(node!)),
    enabled: !!node,
    retry: false,
    refetchInterval: (q) => (downloading(q.state.data) ? NODE_POLL_MS : false),
  });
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
