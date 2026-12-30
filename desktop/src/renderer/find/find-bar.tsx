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

/** `newestFirst`: the next match is the one above (a chat). */
export function FindBar({ find, name, newestFirst = false }: { find: Find; name: string; newestFirst?: boolean }) {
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

  const found = !query.trim() ? "" : !shown ? "Searching…" : shown.total ? `${number(shown.current)} of ${number(shown.total)}` : "No matches";
  const recent = !!found && !!shown?.recent;
  const none = !query.trim() || !shown?.total;
  const label = `Find in ${name}`;
  const again = shortcutKeycap("find").replace("F", "");
  const next = `${again}G`;
  const back = again.startsWith("⌘") ? "⌘⇧G" : "Ctrl+Shift+G";
  const [up, down] = newestFirst
    ? [{ step: 1, label: "Older match", keys: next } as const, { step: -1, label: "Newer match", keys: back } as const]
    : [{ step: -1, label: "Previous match", keys: back } as const, { step: 1, label: "Next match", keys: next } as const];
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
          maxLength={1000}
          onChange={(e) => find.type(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            find.step(e.shiftKey ? -1 : 1);
          }}
        />
        <span className={styles.count} role="status" data-find-count="" title={recent ? "Older messages could not be searched" : undefined}>
          {recent ? `${found} · recent only` : found}
        </span>
      </label>
      <button data-command="find.step" type="button" className={styles.arrow} aria-label={up.label} title={`${up.label} (${up.keys})`} disabled={none} onClick={() => find.step(up.step)}>
        <Arrow d="m4.5 9.75 3.5-3.5 3.5 3.5" />
      </button>
      <button data-command="find.step" type="button" className={styles.arrow} aria-label={down.label} title={`${down.label} (${down.keys})`} disabled={none} onClick={() => find.step(down.step)}>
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
