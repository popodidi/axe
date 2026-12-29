"use client";
import { actionIcons } from "@axe-os/tokens";
import { useEffect, useRef, useState } from "react";
import { cx } from "./cx";
import { IconShapes } from "./icon-shapes";
import { Input } from "./field";
import { Select, type Option } from "./select";
import styles from "./inline-edit.module.css";

/**
 * Click-to-edit value (plan §4.1). At rest it is text with a hover pencil; a
 * click (or Enter/Space on focus) turns it into an Input, or a Select when
 * `options` is given (focused; picking another value commits, Esc or focus
 * leaving cancels). Enter commits, Esc cancels, blur commits when dirty;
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
  const picker = useRef<HTMLSpanElement>(null);
  const rest = useRef<HTMLButtonElement>(null);
  const done = useRef(false);
  // The frame that returns focus after a close: a reopen (or unmount) drops
  // it, so it cannot pull focus back after the user has moved on.
  const refocusFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(refocusFrame.current), []);
  useEffect(() => {
    if (!editing) return;
    if (input.current) input.current.select();
    else picker.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus();
  }, [editing]);
  const open = () => {
    if (disabled || saving !== null) return;
    cancelAnimationFrame(refocusFrame.current);
    done.current = false;
    setDraft(value);
    setEditing(true);
  };
  const close = (refocus: boolean) => {
    setEditing(false);
    if (refocus) refocusFrame.current = requestAnimationFrame(() => rest.current?.focus());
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
  // The picker cancels like the text field: Esc (once its menu is closed;
  // an open menu handles Esc itself) and focus leaving it.
  const cancel = (refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    close(refocus);
  };
  if (editing && options)
    return (
      <span
        ref={picker}
        className={cx(styles.edit, className)}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || e.defaultPrevented) return;
          e.preventDefault();
          e.stopPropagation();
          cancel(true);
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) cancel(false);
        }}
      >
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
              cancel(true);
            }
          }}
          onBlur={() => {
            if (draft !== value) void commit(draft, false);
            else cancel(false);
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
        <IconShapes icon={actionIcons.rename} />
      </svg>
    </button>
  );
}
