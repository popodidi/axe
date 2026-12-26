"use client";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cx } from "./cx";
import styles from "./tabs.module.css";
// One indicator moves to the active tab. Changing tabs travels 160ms (zero with
// reduced motion); mounting (restored URLs too) and later layout changes, such
// as a web font swapping in, place it without a transition. Focus stays on the
// activated tab.
export function Tabs({
  tabs,
  value,
  onChange,
  className,
  "aria-label": label,
  "data-command": command,
}: {
  tabs: string[];
  value: string;
  onChange: (tab: string) => void;
  className?: string;
  "aria-label"?: string;
  /** What the tabs do, for the app that lists its controls. */
  "data-command"?: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = list.current;
    const bar = indicator.current;
    if (!root || !bar) return;
    const place = () => {
      const tab = root.querySelector<HTMLElement>('[aria-selected="true"]');
      const left = (tab?.offsetLeft ?? 0) + "px";
      const width = (tab?.offsetWidth ?? 0) + "px";
      const moved =
        bar.style.getPropertyValue("--tab-left") !== left ||
        bar.style.getPropertyValue("--tab-width") !== width;
      bar.style.setProperty("--tab-left", left);
      bar.style.setProperty("--tab-width", width);
      return moved;
    };
    const snap = () => {
      // The observer's first call follows every tab change; leave that travel be.
      if (!place()) return;
      delete bar.dataset.ready;
      // Commit the new place while the bar has no transition.
      void bar.offsetWidth;
      bar.dataset.ready = "true";
    };
    if (bar.dataset.ready) place();
    else snap();
    const observer = new ResizeObserver(snap);
    observer.observe(root);
    // The list keeps its size when only the tabs change theirs.
    for (const tab of root.querySelectorAll('[role="tab"]')) observer.observe(tab);
    return () => observer.disconnect();
  }, [value]);
  return (
    <div ref={list} role="tablist" data-command={command} aria-label={label} className={cx(styles.tabs, className)}>
      {tabs.map((t) => (
        <Tab key={t} selected={value === t} onClick={() => onChange(t)}>
          {t}
        </Tab>
      ))}
      <span ref={indicator} aria-hidden className={styles.indicator} />
    </div>
  );
}
function Tab({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      data-label={children}
      className={styles.tab}
      onClick={onClick}
    >
      {children as ReactNode}
    </button>
  );
}
