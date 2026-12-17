/**
 * The window side of remote control: RcHost's read, apply and act calls go
 * to the renderer (`axe:rc-call`) and come back as `axe:rc-reply`, each
 * with its own id. No window: no call (RcHost answers `rc_unavailable`);
 * a window that does not answer in time: `rc_unavailable` too.
 */
import { RC_UI_TIMEOUT_MS, rcError, type RcUiCall, type RcUiReply } from "../../shared/rc";

type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };

export class RcUiChannel {
  private next = 0;
  private pending = new Map<number, { done: (r: RcUiReply) => void; timer: unknown }>();

  constructor(
    /** Sends a call to the window; false when there is none. */
    private readonly send: (id: number, call: RcUiCall) => boolean,
    private readonly timers: Timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    private readonly timeoutMs = RC_UI_TIMEOUT_MS,
  ) {}

  call(call: RcUiCall): Promise<RcUiReply> | null {
    const id = ++this.next;
    return new Promise<RcUiReply>((resolve) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: rcError(409, "rc_unavailable", "the window did not answer", "open the window, then retry") });
      }, this.timeoutMs);
      this.pending.set(id, { done: resolve, timer });
      if (!this.send(id, call)) {
        this.timers.clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: rcError(409, "rc_unavailable", "Axe Desktop has no window open", "open the window, then retry") });
      }
    });
  }

  /** The window's answer to call `id`; a late or unknown one is dropped. */
  reply(id: number, reply: RcUiReply) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.timers.clearTimeout(p.timer);
    p.done(reply);
  }
}
