/**
 * What a client remembers of the changes its server refused, and why in plain
 * words. Nothing is sent without the connection or kept for later. Without
 * permission (403) that action is off with the reason; one the server does
 * not know is not shown again. Both hold until the client connects anew.
 */
import type { Result } from "@axe-os/api-types";
import { noRoute, type HubAction } from "@axe-os/data-hub";

/** A refusal in plain words, with the server's own and its status. */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly said: string,
    /** The key may not do this at all: the action is off now. */
    readonly off = false,
    /** The server does not know it. */
    readonly old = false,
  ) {
    super(message);
  }
}

export type WriteKind<R extends string> = {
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
export type Refused<R extends string> = { denied: ReadonlySet<R>; gone: ReadonlySet<R> };

/** The refusals of one kind of change, by `profile`: whatever names one server and key. */
export function refusals<R extends string>(kind: WriteKind<R>) {
  const none: Refused<R> = { denied: new Set(), gone: new Set() };
  const refused = new Map<string, Refused<R>>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((f) => f());
  const mayNot = (rights: Iterable<R>) => {
    const all = [...rights].map((r) => kind.may[r]);
    return `The key this app signed in with may not ${all.length > 1 ? `${all.slice(0, -1).join(", ")} or ${all[all.length - 1]}` : all[0]}.`;
  };
  return {
    mayNot,
    of: (profile: string): Refused<R> => refused.get(profile) ?? none,
    subscribe(f: () => void) {
      listeners.add(f);
      return () => void listeners.delete(f);
    },
    /** Forgets what was refused: `profile`'s, or all. */
    forget(profile?: string) {
      if (profile === undefined) refused.clear();
      else if (!refused.delete(profile)) return;
      changed();
    },
    /** Sends `action` by `post`; a refusal is thrown in plain words. */
    async send<T>(profile: string, offline: boolean, post: (a: HubAction) => Promise<Result<unknown>>, action: HubAction): Promise<T> {
      if (offline) throw new Refusal("The server is offline. Nothing was sent.", 0, "");
      const r = await post(action);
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
      throw new Refusal(r.status === 403 ? mayNot([right]) : old ? "This server is too old for that. Update it to use it here." : kind.plain(r.error), r.status, r.error, r.status === 403, old);
    },
  };
}

/** `error` as a sentence, or that there was none. */
export const sentence = (error: string) => (error ? `${error[0]!.toUpperCase()}${error.slice(1)}` : "The server gave no reason.");
