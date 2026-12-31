/**
 * The presses of bots' buttons made on this phone: which one is on its way,
 * done or failed. Kept outside the chat's screen, so one is not forgotten
 * when its message scrolls away or the chat is left.
 */
import { flagsOf, type ChatMessage, type Result } from "@axe-os/api-types";
import { PressKeys, pressedIn, type Decision } from "@axe-os/client-core";
import { newKey } from "./writing";

export type Press = { state: "pending" | "done"; data: string } | { state: "failed"; error: string };

const buttonsOf = (m: ChatMessage) => JSON.stringify(flagsOf(m).buttons);

export class Presses {
  private keys = new PressKeys(newKey);
  private at = new Map<number, { press: Press; buttons: string }>();
  private listeners = new Set<() => void>();

  constructor(private readonly post: (m: ChatMessage, data: string, key: string) => Promise<Result<ChatMessage>>) {}

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };

  /** The press made here on the buttons `m` has now. */
  of = (m: ChatMessage): Press | undefined => {
    const got = this.at.get(m.id);
    return got && got.buttons === buttonsOf(m) ? got.press : undefined;
  };

  private set(m: ChatMessage, press: Press) {
    this.at.set(m.id, { press, buttons: buttonsOf(m) });
    for (const cb of this.listeners) cb();
  }

  /** One press per message: another one while it is on its way or done sends nothing. `last`: the press the chat shows. */
  async press(m: ChatMessage, data: string, last: Decision | undefined) {
    const before = this.of(m);
    if (before && before.state !== "failed") return;
    this.set(m, { state: "pending", data });
    const keys = this.keys;
    const r = await this.post(m, data, keys.keyFor(m, last)).catch((e: unknown): Result<ChatMessage> => ({ ok: false, status: 0, error: e instanceof Error ? e.message : "The press failed" }));
    // Forgotten meanwhile: a message with that id may be another server's now.
    if (this.keys !== keys) return;
    this.set(m, r.ok ? { state: "done", data: pressedIn(r.value, data) } : { state: "failed", error: r.error });
  }

  forget() {
    this.at.clear();
    this.keys = new PressKeys(newKey);
  }
}
