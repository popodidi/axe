/**
 * The one way the window changes something on the server: nothing is sent
 * without the connection or kept for later, a second press while one is under
 * way does nothing, and what the server refused for good is remembered for
 * this connection. Without permission (403) that action is off with the
 * reason; one the server does not know is not shown again.
 *
 * `bot-writes.ts` and `node-writes.ts` say what there is to be allowed.
 */
import { noRoute, type HubAction } from "@axe-os/data-hub";
import { useToast } from "@axe-os/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Result } from "../shared/ipc";
import { useAxe } from "./api";
import { INITIAL, useConnection } from "./use-connection";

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

/** A refusal in plain words, with the server's own and its status. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly said: string,
    /** The key may not do this at all: the action is off now. */
    readonly off = false,
  ) {
    super(message);
  }
}

type Kind<R extends string> = {
  /** What a key may be allowed apart from the rest, in words. */
  may: Readonly<Record<R, string>>;
  /** Which of them an action needs. */
  rightOf: (a: HubAction) => R;
  /** Why the server refused, without its command hints. */
  plain: (error: string) => string;
  /** A 403 for these words only, not for the action as a whole. */
  once?: (error: string) => string | null;
  /** What a notice is about: a newer one takes the place of the last. */
  about: (a: HubAction) => string | undefined;
};
type Refused<R extends string> = { denied: ReadonlySet<R>; gone: ReadonlySet<R> };

export function serverWrites<R extends string>(kind: Kind<R>) {
  const none: Refused<R> = { denied: new Set(), gone: new Set() };
  const refused = new Map<string, Refused<R>>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((f) => f());
  const subscribe = (f: () => void) => {
    listeners.add(f);
    return () => void listeners.delete(f);
  };
  /** Forgets what was refused: `profile`'s, or all (tests). */
  const forget = (profile?: string) => {
    if (profile === undefined) refused.clear();
    else if (!refused.delete(profile)) return;
    changed();
  };
  const mayNot = (rights: Iterable<R>) => {
    const all = [...rights].map((r) => kind.may[r]);
    return `The key this app signed in with may not ${all.length > 1 ? `${all.slice(0, -1).join(", ")} or ${all[all.length - 1]}` : all[0]}.`;
  };

  /** `says`: the page these are used on tells what the key may not do, so no notice does. */
  function useWrites(profile: string, says = false): Writes<R> {
    const api = useAxe();
    const toast = useToast();
    const conn = useConnection();
    const offline = conn.status !== "connected";
    const { denied, gone } = useSyncExternalStore(subscribe, () => refused.get(profile) ?? none);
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
    const send = useCallback(
      async <T,>(action: HubAction): Promise<T> => {
        if (offline) throw new Refusal("The server is offline. Nothing was sent.", 0, "");
        const r = (await api.hubAction(action)) as Result<unknown>;
        if (r.ok) return r.value as T;
        const right = kind.rightOf(action);
        const once = r.status === 403 ? kind.once?.(r.error) : null;
        if (once) throw new Refusal(once, r.status, r.error);
        const old = r.status === 501 || noRoute(r);
        if (r.status === 403 || old) {
          const now = refused.get(profile) ?? none;
          refused.set(profile, r.status === 403 ? { ...now, denied: new Set(now.denied).add(right) } : { ...now, gone: new Set(now.gone).add(right) });
          changed();
        }
        throw new Refusal(r.status === 403 ? mayNot([right]) : old ? "This server is too old for that. Update it to use it here." : kind.plain(r.error), r.status, r.error, r.status === 403);
      },
      [api, offline, profile],
    );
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

/** `error` as a sentence, or that there was none. */
export const sentence = (error: string) => (error ? `${error[0]!.toUpperCase()}${error.slice(1)}` : "The server gave no reason.");
