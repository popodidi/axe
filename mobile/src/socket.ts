/**
 * React Native's WebSocket as the link's `LinkSocket`. It can send a ping but
 * never tells of a pong, so a ping also asks the client for a sign of life
 * (session.ts `alive`).
 */
import type { LinkSocket } from "@axe-os/client-core";

/** `behind`: the server has messages this socket did not bring. */
export type Sign = "alive" | "silent" | "behind";

type NativeSocket = WebSocket & { ping?(): void };
type Native = new (url: string, protocols: undefined, options: { headers: Record<string, string> }) => NativeSocket;

export function openSocket(url: string, headers: Record<string, string>, alive: () => Promise<Sign>): LinkSocket {
  const ws = new (WebSocket as unknown as Native)(url, undefined, { headers });
  const on = new Map<string, ((...args: never[]) => void)[]>();
  const tell = (ev: string, ...args: unknown[]) => {
    for (const cb of on.get(ev) ?? []) (cb as (...a: unknown[]) => void)(...args);
  };
  let ended = false;
  const end = (code: number, reason?: string) => {
    if (ended) return;
    ended = true;
    tell("close", code, reason);
  };
  const terminate = () => {
    ws.close();
    end(1006);
  };
  ws.onopen = () => tell("open");
  ws.onmessage = (e) => tell("message", e.data);
  ws.onerror = (e) => tell("error", e);
  ws.onclose = (e) => end(e.code ?? 1006, e.reason);
  return {
    on: ((ev: string, cb: (...args: never[]) => void) => void on.set(ev, [...(on.get(ev) ?? []), cb])) as LinkSocket["on"],
    close: (code) => ws.close(code),
    ping() {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.ping?.();
      void alive().then((sign) => {
        if (ended) return;
        if (sign === "alive") tell("pong");
        else if (sign === "behind") terminate();
      });
    },
    terminate,
  };
}
