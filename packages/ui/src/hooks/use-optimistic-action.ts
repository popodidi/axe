"use client";
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  initialOptimistic,
  optimisticReducer,
  PENDING_DELAY_MS,
  shown,
  TIMEOUT_MS,
  type OptimisticEvent,
  type OptimisticState,
} from "./optimistic";

/**
 * Optimistic write (plan §4.1) over a value the server owns (`value`, kept
 * current by SSE or polling). `run(next)` shows `next` at once and calls
 * `action(next)`; it returns false without writing while a write is in
 * flight. `pending` is true only after 250ms. A failure or a timeout rolls
 * the value back and calls `onError` (e.g. an error toast); success keeps
 * `next` until the server's value moves, or until the next `read` after
 * the reply. See ./optimistic.ts.
 */
export function useOptimisticAction<V>({
  value,
  action,
  onError,
  errorText = (e) => (e instanceof Error ? e.message : String(e)),
  timeoutMs = TIMEOUT_MS,
  read,
}: {
  value: V;
  /** Changes on every read of the server (e.g. the loaded record): a read
   * after the write's reply shows the server's value even if it did not
   * move (another client undid the write). */
  read?: unknown;
  action: (next: V) => Promise<unknown>;
  onError?: (message: string) => void;
  errorText?: (error: unknown) => string;
  timeoutMs?: number;
}) {
  const [state, dispatch] = useReducer(
    (s: OptimisticState<V>, e: OptimisticEvent<V>) => optimisticReducer(s, e),
    value,
    initialOptimistic,
  );
  // Set synchronously in run(), so a second call in the same tick is refused
  // before React re-renders.
  const inflight = useRef<number | null>(null);
  const seqRef = useRef(0);
  const callbacks = useRef({ action, onError, errorText });
  useEffect(() => {
    callbacks.current = { action, onError, errorText };
  });
  useEffect(() => dispatch({ type: "server", value }), [value]);
  const lastRead = useRef(read);
  useEffect(() => {
    if (Object.is(lastRead.current, read)) return;
    lastRead.current = read;
    dispatch({ type: "read", value });
    // `value` is the read's value; only a new read dispatches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const run = useCallback(
    (next: V) => {
      if (inflight.current !== null) return false;
      const seq = ++seqRef.current;
      inflight.current = seq;
      dispatch({ type: "submit", value: next });
      timers.current.push(
        setTimeout(() => dispatch({ type: "pending", seq }), PENDING_DELAY_MS),
        setTimeout(() => {
          if (inflight.current !== seq) return;
          inflight.current = null;
          dispatch({ type: "timeout", seq });
          callbacks.current.onError?.("The request timed out.");
        }, timeoutMs),
      );
      callbacks.current.action(next).then(
        () => {
          if (inflight.current !== seq) return;
          inflight.current = null;
          dispatch({ type: "settle", seq, ok: true });
        },
        (e) => {
          if (inflight.current !== seq) return;
          inflight.current = null;
          const error = callbacks.current.errorText(e);
          dispatch({ type: "settle", seq, ok: false, error });
          callbacks.current.onError?.(error);
        },
      );
      return true;
    },
    [timeoutMs],
  );
  return {
    value: shown(state),
    pending: state.pending,
    busy: state.inflight !== null,
    error: state.error,
    run,
  };
}
