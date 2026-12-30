import type { Meter } from "@axe-os/client-core/runtimes";
import styles from "./budget-bar.module.css";
// A spend against its weekly limit: the amount, then a track filled to the
// share of the limit (danger once over). Shared by the Goals page and the bot
// board, so a budget looks the same wherever it shows. `name` leads the
// amount where no column head says what the meter is, `suffix` says what it
// counts (`used`), and `note` (a runtime quota's reset, task 3153) follows
// the track.
export function BudgetBar({
  meter,
  label,
  name,
  suffix,
  note,
}: {
  meter: Meter;
  label: string;
  name?: string;
  suffix?: string;
  note?: string;
}) {
  return (
    <div className={styles.meter}>
      <span>
        {name && <span className={styles.name}>{name} </span>}
        <span className={styles.mono}>{meter.text}</span>
        {suffix && <span className={styles.name}> {suffix}</span>}
      </span>
      {meter.share !== null && (
        <span
          className={styles.track}
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(meter.share * 100)}
          aria-valuetext={meter.text}
        >
          {/* SVG geometry, not an inline style: components style through CSS modules. */}
          <svg aria-hidden="true" viewBox="0 0 100 1" preserveAspectRatio="none" className={styles.bar}>
            <rect className={styles.fill} data-over={meter.over} width={meter.share * 100} height="1" />
          </svg>
        </span>
      )}
      {note && <span className={styles.note}>{note}</span>}
    </div>
  );
}
