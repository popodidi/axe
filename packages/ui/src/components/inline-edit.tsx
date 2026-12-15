"use client";
import { useEffect, useRef, useState } from "react";
import { cx } from "./cx";
import { Input } from "./field";
import { Select, type Option } from "./select";
import styles from "./inline-edit.module.css";

/**
 * Click-to-edit value (plan §4.1). At rest it is text with a hover pencil; a
 * click (or Enter/Space on focus) turns it into an Input, or a Select when
 * `options` is given. Enter commits, Esc cancels, blur commits when dirty;
 * the line height never changes. `onCommit` may be async: while it runs the
 * text shows the new value dimmed; a thrown error restores the old value and
 * reopens the editor with the typed text (the caller reports the error).
 */
export function InlineEdit({
  value,
  label,
  onCommit,
  options,
  placeholder,
  disabled = false,
  className,
}: {
  value: string;
  /** Accessible name, e.g. "Instance name". */
  label: string;
  onCommit: (next: string) => Promise<unknown> | unknown;
  options?: Option[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const rest = useRef<HTMLButtonElement>(null);
  const done = useRef(false);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  const open = () => {
    if (disabled || saving !== null) return;
    done.current = false;
    setDraft(value);
    setEditing(true);
  };
  const close = (refocus: boolean) => {
    setEditing(false);
    if (refocus) requestAnimationFrame(() => rest.current?.focus());
  };
  const commit = async (next: string, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    close(refocus);
    if (next === value) return;
    setSaving(next);
    try {
      await onCommit(next);
    } catch {
      setDraft(next);
      done.current = false;
      setEditing(true);
    } finally {
      setSaving(null);
    }
  };
  if (editing && options)
    return (
      <span className={cx(styles.edit, className)}>
        <Select
          ariaLabel={label}
          value={draft}
          options={options}
          onChange={(v) => void commit(v, true)}
        />
      </span>
    );
  if (editing)
    return (
      <span className={cx(styles.edit, className)}>
        <Input
          ref={input}
          compact
          aria-label={label}
          className={styles.input}
          value={draft}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void commit(draft, true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              done.current = true;
              close(true);
            }
          }}
          onBlur={() => {
            if (draft !== value) void commit(draft, false);
            else if (!done.current) {
              done.current = true;
              close(false);
            }
          }}
        />
      </span>
    );
  const shown = saving ?? value;
  const text = options?.find((o) => o.value === shown)?.label ?? shown;
  return (
    <button
      ref={rest}
      type="button"
      className={cx(styles.rest, className)}
      aria-label={`${label}: ${text || placeholder || "empty"}. Edit`}
      data-saving={saving !== null || undefined}
      disabled={disabled}
      onClick={open}
    >
      <span className={styles.text} data-empty={!text || undefined}>
        {text || placeholder}
      </span>
      <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.pen}>
        <path d="M10.5 2.5l3 3-8 8H2.5v-3z" />
      </svg>
    </button>
  );
}
