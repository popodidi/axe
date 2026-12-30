/** The find field in a header: the words, how many matches, previous, next, Done. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { shortcutKeycap } from "../../shared/shortcuts";
import { useFindState, type Find } from "./find";
import styles from "./find-bar.module.css";

/** A header wider than this keeps its own buttons beside the field. */
const WIDE = 760;
/** A search shorter than this never says it is searching. */
const SLOW_MS = 150;

/** Whether the field shows, and whether it takes the whole header (`width` px). Not the words: a letter must not draw the pane again. */
export function useFindBar(find: Find, width: number): { open: boolean; full: boolean } {
  const isOpen = () => find.get().open;
  const open = useSyncExternalStore(find.subscribe, isOpen, isOpen);
  return { open, full: open && width > 0 && width <= WIDE };
}

const number = (n: number) => n.toLocaleString("en-US");

export function FindBar({ find, name }: { find: Find; name: string }) {
  const { query, count, asked } = useFindState(find);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [asked]);

  const [shown, setShown] = useState(count);
  if (count && count !== shown) setShown(count);
  useEffect(() => {
    if (count) return;
    const t = setTimeout(() => setShown(null), SLOW_MS);
    return () => clearTimeout(t);
  }, [count]);

  const words = !query.trim() ? "" : !shown ? "Searching…" : shown.total ? `${number(shown.current)} of ${number(shown.total)}` : "No matches";
  const none = !query.trim() || !shown?.total;
  const label = `Find in ${name}`;
  const again = shortcutKeycap("find").replace("F", "");
  return (
    <div className={styles.bar} data-find-bar="" role="search" aria-label={label}>
      <label className={styles.field}>
        <svg className={styles.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
          <circle cx="7" cy="7" r="4.25" />
          <path d="m10.2 10.2 3.3 3.3" />
        </svg>
        <input
          data-command="find.query"
          ref={input}
          className={styles.input}
          type="text"
          value={query}
          placeholder={label}
          aria-label={label}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => find.type(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            find.step(e.shiftKey ? -1 : 1);
          }}
        />
        <span className={styles.count} role="status" data-find-count="">
          {words}
        </span>
      </label>
      <button data-command="find.step" type="button" className={styles.arrow} aria-label="Previous match" title={`Previous match (${again.startsWith("⌘") ? "⌘⇧G" : "Ctrl+Shift+G"})`} disabled={none} onClick={() => find.step(-1)}>
        <Arrow d="m4.5 9.75 3.5-3.5 3.5 3.5" />
      </button>
      <button data-command="find.step" type="button" className={styles.arrow} aria-label="Next match" title={`Next match (${again}G)`} disabled={none} onClick={() => find.step(1)}>
        <Arrow d="m4.5 6.25 3.5 3.5 3.5-3.5" />
      </button>
      <button data-command="find.close" type="button" className={styles.done} title="Close find (Esc)" onClick={() => find.close()}>
        Done
      </button>
    </div>
  );
}

function Arrow({ d }: { d: string }) {
  return (
    <svg className={styles.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
