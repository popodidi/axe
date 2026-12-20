/**
 * The state machine behind useOptimisticAction (plan §4.1), pure so the
 * hook and its model-based test (optimistic.mbt.test.ts) share it.
 *
 * - `submit` shows the new value at once; a second submit while one is in
 *   flight is refused (no duplicate writes).
 * - `pending` turns on only when the write is still out after the pending
 *   delay (250ms), so fast writes never flash a spinner.
 * - `settle` with ok keeps the optimistic value until the server's own value
 *   moves (the next SSE or poll revision), then shows the server's; a failure
 *   or `timeout` rolls back to the server's value and records the error.
 * - A reply for an older request (after a timeout, or out of order) is
 *   ignored.
 * - `read` is one read of the server's value (each load, moved or not):
 *   once no write is in flight it shows the server's value, so a write
 *   another client undid while it was out still converges; in flight it
 *   counts only when the value moved.
 */
export type OptimisticState<V> = {
  /** The server's latest value (the source of truth). */
  server: V;
  /** The value shown in place of the server's, until it reconciles. */
  override: { value: V } | null;
  /** The request in flight, by sequence number. */
  inflight: number | null;
  /** The server value moved while the request was in flight. */
  moved: boolean;
  pending: boolean;
  error: string | null;
  seq: number;
};

export type OptimisticEvent<V> =
  | { type: "submit"; value: V }
  | { type: "pending"; seq: number }
  | { type: "settle"; seq: number; ok: true }
  | { type: "settle"; seq: number; ok: false; error: string }
  | { type: "timeout"; seq: number }
  | { type: "server"; value: V }
  | { type: "read"; value: V };

export const PENDING_DELAY_MS = 250;
export const TIMEOUT_MS = 15000;

export function initialOptimistic<V>(server: V): OptimisticState<V> {
  return { server, override: null, inflight: null, moved: false, pending: false, error: null, seq: 0 };
}

/** The value the UI shows. */
export const shown = <V>(s: OptimisticState<V>): V => (s.override ? s.override.value : s.server);

export function optimisticReducer<V>(
  s: OptimisticState<V>,
  e: OptimisticEvent<V>,
  same: (a: V, b: V) => boolean = Object.is,
): OptimisticState<V> {
  switch (e.type) {
    case "submit": {
      if (s.inflight !== null) return s;
      const seq = s.seq + 1;
      return { ...s, seq, inflight: seq, override: { value: e.value }, moved: false, pending: false, error: null };
    }
    case "pending":
      return e.seq === s.inflight && !s.pending ? { ...s, pending: true } : s;
    case "settle": {
      if (e.seq !== s.inflight) return s;
      const done = { ...s, inflight: null, pending: false, moved: false };
      if (!e.ok) return { ...done, override: null, error: e.error };
      const reconciled = s.moved || (s.override !== null && same(s.override.value, s.server));
      return { ...done, override: reconciled ? null : s.override, error: null };
    }
    case "timeout":
      if (e.seq !== s.inflight) return s;
      return { ...s, inflight: null, pending: false, moved: false, override: null, error: "The request timed out." };
    case "server": {
      if (same(e.value, s.server) && s.inflight === null) return s;
      if (s.inflight !== null) return { ...s, server: e.value, moved: true };
      return { ...s, server: e.value, override: null };
    }
    case "read": {
      if (s.inflight !== null) return same(e.value, s.server) ? s : { ...s, server: e.value, moved: true };
      if (s.override === null && same(e.value, s.server)) return s;
      return { ...s, server: e.value, override: null };
    }
  }
}
