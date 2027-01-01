/**
 * The owner's pins as this phone shows them: the server's list with the
 * changes made here on top. A change shows at once and goes to the server
 * after the ones before it; its answer, or its refusal, takes it off again,
 * and what is left is the server's list.
 */
import { addPin, movePin, parseRef, pinSizes, removePin, resizePin, widgetOf } from "@axe-os/client-core";
import type { Pin, PinList, PinSize, Result } from "@axe-os/api-types";
import type { Item } from "./links";

export type PinChange =
  | { do: "add"; item: string; size: PinSize }
  | { do: "size"; item: string; size: PinSize }
  /** `before`: the pin it comes before; null: the end. */
  | { do: "move"; item: string; before: string | null }
  | { do: "remove"; item: string };

/** The size of a new pin; Desktop's are the same. */
export const NEW_SIZE: PinSize = "small";

const apply = (pins: readonly Pin[], c: PinChange): readonly Pin[] =>
  c.do === "add" ? addPin(pins, { item: c.item, size: c.size }) : c.do === "size" ? resizePin(pins, c.item, c.size) : c.do === "move" ? movePin(pins, c.item, c.before) : removePin(pins, c.item);

export const withChanges = (pins: readonly Pin[], changes: readonly PinChange[]) => changes.reduce(apply, pins);

const FAILED = { add: "Couldn’t pin", size: "Couldn’t resize", move: "Couldn’t move", remove: "Couldn’t unpin" } as const;

export class Pins {
  private waiting: readonly PinChange[] = [];
  private last: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private listeners = new Set<() => void>();

  constructor(private readonly send: (c: PinChange) => Promise<Result<PinList>>) {}

  /** The changes the server has not answered yet, oldest first. */
  changes = () => this.waiting;

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };

  private set(waiting: readonly PinChange[]) {
    this.waiting = waiting;
    for (const cb of this.listeners) cb();
  }

  /** Shows a change and sends it; why the server refused it, or nothing. */
  async change(c: PinChange): Promise<string> {
    const { epoch } = this;
    this.set([...this.waiting, c]);
    const sent = this.last.then(() => (epoch === this.epoch ? this.send(c) : null));
    this.last = sent.catch(() => {});
    const r = await sent.catch((e: unknown): Result<PinList> => ({ ok: false, status: 0, error: String(e) }));
    if (!r || epoch !== this.epoch) return "";
    this.set(this.waiting.filter((x) => x !== c));
    return r.ok ? "" : `${FAILED[c.do]}: ${r.error}`;
  }

  /** Another server: nothing waiting belongs to it. */
  forget() {
    this.epoch++;
    this.last = Promise.resolve();
    this.set([]);
  }
}

/** The pin an opened item can become, or null. */
export function pinOf(item: Item): string | null {
  const ref = item.kind === "widget" || item.kind === "overview" ? `widget:${item.id}` : item.kind === "pulse" ? "widget:axe.pulse" : item.kind === "doc" ? `doc:${item.path}` : item.kind === "store" ? `widget:${item.id}` : item.kind === "other" ? item.ref : "";
  return pinSizes(ref).length > 0 ? ref : null;
}

/** What opens a pin: a built-in widget by its id, anything else by its reference. */
export const targetOf = (pin: string): string => {
  const ref = parseRef(pin);
  return ref?.kind === "widget" && widgetOf(ref.id) ? ref.id : pin;
};
