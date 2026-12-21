/**
 * A sealed form's fields, shared by onboarding's runtime sign-in and the
 * chat's form card: a secret is masked with Show/Hide, `text` is a
 * multi-line box, `code` a one-time-code input, `choice` a select and
 * `file` a picker with drag and drop (read in the renderer only when
 * sealing, never uploaded). Each field shows its format problem as typed.
 * The values live in the parent, which seals them (`shared/sealing.ts`).
 */
import type { Field } from "@axe/sealed-form";
import { Button, Input } from "@axe-os/ui";
import { useId, useRef, useState } from "react";
import { typedProblem, type FormValue } from "../../shared/sealing";
import styles from "./sealed-form-fields.module.css";

/** The page's default caps (`DEFAULT_MAX` in `@axe/sealed-form`). */
const DEFAULT_MAX: Record<string, number> = { secret: 4096, text: 1024, code: 64, choice: 64, file: 2048 };

export const fieldLabel = (f: Field) => {
  const l = f.label || f.name;
  return l.charAt(0).toUpperCase() + l.slice(1);
};

export const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);

export type SealedFormFieldsProps = {
  fields: Field[];
  values: Record<string, FormValue>;
  onChange: (name: string, v: FormValue | undefined) => void;
  disabled?: boolean;
  /** A field's label (default: its label or name, capitalized). */
  labelOf?: (f: Field) => string;
  placeholderOf?: (f: Field) => string | undefined;
  /** Whether a secret gets the mask and its Show/Hide toggle (default: yes). */
  masked?: (f: Field) => boolean;
  /** `text` fields as a multi-line box (default); single-line where a text is a URL or name (runtime sign-in). */
  multiline?: boolean;
};

function FilePicker({ f, label, value, disabled, onChange, describedBy }: { f: Field; label: string; value: File | undefined; disabled?: boolean; onChange: (v: File | undefined) => void; describedBy?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const max = f.max ?? DEFAULT_MAX.file;
  return (
    <div
      className={styles.file}
      data-over={over || undefined}
      onDragOver={(e) => {
        if (disabled) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!disabled && e.dataTransfer.files[0]) onChange(e.dataTransfer.files[0]);
      }}
    >
      <input
        ref={input}
        type="file"
        className={styles.hidden}
        aria-label={label}
        aria-describedby={describedBy}
        disabled={disabled}
        onChange={(e) => onChange(e.target.files?.[0] ?? undefined)}
      />
      <span className={styles.fileText}>
        <span className={styles.fileName}>{value ? value.name : "Drop a file here"}</span>
        <span className={styles.fileMeta}>{value ? `${bytes(value.size)} · max ${bytes(max)}` : `Up to ${bytes(max)}`}</span>
      </span>
      {value && (
        <Button variant="ghost" disabled={disabled} onClick={() => onChange(undefined)}>
          Remove
        </Button>
      )}
      <Button variant="secondary" disabled={disabled} onClick={() => input.current?.click()}>
        {value ? "Replace…" : "Choose file…"}
      </Button>
    </div>
  );
}

export function SealedFormFields({ fields, values, onChange, disabled, labelOf = fieldLabel, placeholderOf, masked = () => true, multiline = true }: SealedFormFieldsProps) {
  const id = useId();
  const [shown, setShown] = useState<Record<string, boolean>>({});
  return (
    <div className={styles.fields}>
      {fields.map((f) => {
        const label = labelOf(f);
        const v = values[f.name];
        const p = typedProblem(f, v);
        const pid = p ? `${id}-${f.name}-problem` : undefined;
        const text = typeof v === "string" ? v : "";
        const mask = f.type === "secret" && masked(f);
        const set = (x: FormValue | undefined) => onChange(f.name, x);
        let control;
        if (f.type === "file")
          control = <FilePicker f={f} label={label} value={v instanceof File ? v : undefined} disabled={disabled} onChange={set} describedBy={pid} />;
        else if (f.type === "choice")
          control = (
            <select aria-label={label} className={styles.select} value={text} disabled={disabled} onChange={(e) => set(e.target.value)}>
              <option value="">{f.required ? "Choose…" : "None"}</option>
              {(f.choices ?? []).map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          );
        else if (f.type === "text" && multiline)
          control = (
            <textarea
              aria-label={label}
              aria-invalid={p ? true : undefined}
              aria-describedby={pid}
              className={styles.textarea}
              rows={3}
              placeholder={placeholderOf?.(f)}
              value={text}
              disabled={disabled}
              spellCheck={false}
              onChange={(e) => set(e.target.value)}
            />
          );
        else
          control = (
            <Input
              aria-label={label}
              aria-invalid={p ? true : undefined}
              aria-describedby={pid}
              className={styles.secret}
              type={mask && !shown[f.name] ? "password" : "text"}
              placeholder={placeholderOf?.(f) ?? (f.check?.prefix ? `${f.check.prefix}…` : undefined)}
              value={text}
              disabled={disabled}
              onChange={(e) => set(e.target.value)}
              autoComplete={f.type === "code" ? "one-time-code" : "off"}
              spellCheck={false}
            />
          );
        return (
          <label key={f.name} className={styles.field}>
            <span className={styles.label}>{label}</span>
            <span className={styles.inputRow}>
              {control}
              {mask && (
                <Button variant="ghost" aria-pressed={!!shown[f.name]} disabled={disabled} onClick={() => setShown((s) => ({ ...s, [f.name]: !s[f.name] }))}>
                  {shown[f.name] ? "Hide" : "Show"}
                </Button>
              )}
            </span>
            {p && (
              <span id={pid} className={styles.problem} data-testid="format-problem">
                {p}
              </span>
            )}
          </label>
        );
      })}
    </div>
  );
}
