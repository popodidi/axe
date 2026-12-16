import { useCallback, useEffect, useRef, useState } from "react";

/** How long typing pauses before a search box commits its text. */
export const SEARCH_DELAY_MS = 250;

/**
 * A search box's text kept locally while typing, committed after a pause
 * (task 3628). The committed value lives in the URL, and writing it per key
 * re-rendered the whole view per key: keys typed during that render were
 * lost (the controlled input snapped back to the URL's older value) and each
 * key added a history entry. Here the input follows the draft at once and
 * `commit` runs once per pause, on Enter or on blur. A value that changes
 * from outside (Clear filters, Back, a link) replaces the draft and drops a
 * pending commit; the echo of the draft's own commit does not.
 */
export function useSearchDraft(
  value: string,
  commit: (value: string) => void,
  delay = SEARCH_DELAY_MS,
) {
  const [draft, setDraft] = useState(value);
  // The last value seen from outside and the last one this box committed.
  const [seen, setSeen] = useState(value);
  const [sent, setSent] = useState(value);
  if (value !== seen) {
    setSeen(value);
    if (value !== sent) {
      setDraft(value);
      setSent(value);
    }
  }
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<string | null>(null);
  const sentRef = useRef(value);
  const latest = useRef(commit);
  useEffect(() => {
    latest.current = commit;
  });
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const v = pending.current;
    pending.current = null;
    if (v === null) return;
    sentRef.current = v;
    setSent(v);
    latest.current(v);
  }, []);
  const change = useCallback(
    (v: string) => {
      setDraft(v);
      pending.current = v;
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, delay);
    },
    [delay, flush],
  );
  // An outside change wins over a pending edit.
  useEffect(() => {
    if (value === sentRef.current) return;
    sentRef.current = value;
    clearTimeout(timer.current);
    pending.current = null;
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { draft, change, flush };
}
