/**
 * Settings building blocks shared by its sections (settings-dialog.tsx,
 * cli-path.tsx, update-settings.tsx): a labelled row with its control on the
 * right, a segmented radio group and a pill switch.
 */
import { useId } from "react";
import styles from "./settings-dialog.module.css";

export function Row({ label, hint, children, wide = false }: { label: string; hint?: React.ReactNode; children?: React.ReactNode; wide?: boolean }) {
  return (
    <div className={styles.row} data-wide={wide || undefined}>
      <div className={styles.labelCell}>
        <span className={styles.label}>{label}</span>
        {hint && <span className={styles.hint}>{hint}</span>}
      </div>
      <div className={styles.value}>{children}</div>
    </div>
  );
}

export function Segmented<T extends string>({
  name,
  value,
  options,
  onChange,
  disabled = false,
}: {
  name: string;
  value: T;
  /** Value, label and, before the label, a small picture (decorative). */
  options: [T, string, React.ReactNode?][];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  const uid = useId();
  return (
    <div className={styles.segmented} role="radiogroup" aria-label={name} aria-disabled={disabled || undefined}>
      {options.map(([v, label, picture]) => (
        <label key={v} className={styles.segment} data-checked={v === value || undefined}>
          <input type="radio" name={`${uid}-${name}`} value={v} checked={v === value} disabled={disabled} onChange={() => onChange(v)} />
          {picture}
          {label}
        </label>
      ))}
    </div>
  );
}

/** A labelled pill switch (role="switch"): the label and hint on the left. */
export function SwitchRow({ label, hint, checked, disabled = false, onChange }: { label: string; hint?: React.ReactNode; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <div className={styles.switchRow}>
      <div className={styles.labelCell}>
        <span className={styles.switchLabel} id={id}>
          {label}
        </span>
        {hint && <span className={styles.hint}>{hint}</span>}
      </div>
      <input type="checkbox" role="switch" className={styles.switch} aria-labelledby={id} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </div>
  );
}
