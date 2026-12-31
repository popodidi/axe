/**
 * The one way the window changes something on the server: nothing is sent
 * without the connection or kept for later, a second press while one is under
 * way does nothing, and what the server refused for good is remembered for
 * this connection. Without permission (403) that action is off with the
 * reason; one the server does not know is not shown again.
 *
 * `bot-writes.ts` and `node-writes.ts` say what there is to be allowed.
 */
import { Refusal, refusals, type WriteKind } from "@axe-os/client-core/writes";
import type { HubAction } from "@axe-os/data-hub";
import { useToast } from "@axe-os/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Result } from "../shared/ipc";
import { useAxe } from "./api";
import { INITIAL, useConnection } from "./use-connection";

export { Refusal, sentence } from "@axe-os/client-core/writes";

export type Writes<R extends string> = {
  /** No connection: every action is off. */
  offline: boolean;
  denied: ReadonlySet<R>;
  gone: ReadonlySet<R>;
  /** Whether an action can be pressed now. */
  can: (right: R) => boolean;
  busy: (id: string) => boolean;
  /** Sends `action`; a refusal is thrown in plain words, for a dialog or a form to show beside what was asked. */
  send: <T = unknown>(action: HubAction) => Promise<T>;
  /** Sends `action` from a button of its own; `said` tells a success, a toast a refusal. Whether it went through. */
  run: (id: string, action: HubAction, said: (value: unknown) => string) => Promise<boolean>;
};

export function serverWrites<R extends string>(kind: WriteKind<R>) {
  const { of, subscribe, forget, mayNot, send: sent } = refusals(kind);

  /** `says`: the page these are used on tells what the key may not do, so no notice does. */
  function useWrites(profile: string, says = false): Writes<R> {
    const api = useAxe();
    const toast = useToast();
    const conn = useConnection();
    const offline = conn.status !== "connected";
    const { denied, gone } = useSyncExternalStore(subscribe, () => of(profile));
    const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
    const going = useRef(new Set<string>());
    // Connected again: another key, or a newer server.
    const lost = useRef(false);
    useEffect(() => {
      if (conn === INITIAL) return;
      if (offline) lost.current = true;
      else if (lost.current) {
        lost.current = false;
        forget(profile);
      }
    }, [conn, offline, profile]);
    const send = useCallback(<T,>(action: HubAction) => sent<T>(profile, offline, (a) => api.hubAction(a) as Promise<Result<unknown>>, action), [api, offline, profile]);
    const run: Writes<R>["run"] = async (id, action, said) => {
      if (going.current.has(id)) return false;
      going.current.add(id);
      setPending(new Set(going.current));
      try {
        toast.success(said(await send(action)), undefined, kind.about(action));
        return true;
      } catch (e) {
        if (!(says && e instanceof Refusal && e.off)) toast.error("That did not work", e instanceof Error ? e.message : String(e), kind.about(action));
        return false;
      } finally {
        going.current.delete(id);
        setPending(new Set(going.current));
      }
    };
    return { offline, denied, gone, can: (right) => !offline && !denied.has(right) && !gone.has(right), busy: (id) => pending.has(id), send, run };
  }
  return { useWrites, mayNot, forget };
}
