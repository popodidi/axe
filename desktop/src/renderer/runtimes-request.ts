/**
 * "Fix this runtime" from anywhere in the window (the chat's banner, the
 * tour, a notification, Pulse): the shell opens Settings on Runtimes.
 */
import { useEffect } from "react";
import type { RuntimesPage } from "../shared/settings-sections";

const wanted = new Set<(page?: RuntimesPage) => void>();
export function requestRuntimes(page?: RuntimesPage) {
  wanted.forEach((f) => f(page));
}
export function useRuntimesRequest(open: (page?: RuntimesPage) => void) {
  useEffect(() => {
    wanted.add(open);
    return () => void wanted.delete(open);
  }, [open]);
}
