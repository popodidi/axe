import type { ReactNode } from "react";
import { cx, Panel } from "../ui";
import stats from "./stats.module.css";

/**
 * A view's title section, as Settings has it (owner #8758, #8761, task
 * 3127): the view's name, one line on what it lists, then its controls
 * (the search and filters every list view shares, Store's too).
 */
export function PageHeader({
  title,
  lede,
  className,
  children,
}: {
  title: string;
  lede: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <Panel aria-label="View header" className={cx(stats.header, className)}>
      <div className={stats.titleRow}>
        <div>
          <h1 id="list-heading" tabIndex={-1} className={stats.title}>
            {title}
          </h1>
          <p className={stats.lede}>{lede}</p>
        </div>
      </div>
      {children}
    </Panel>
  );
}
