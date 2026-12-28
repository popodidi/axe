"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "./button";
import styles from "./command.module.css";
// Resolves true only after the clipboard accepted the text.
export type CopyHandler = (command: string) => Promise<boolean> | boolean | void;
const resetAfter = 1500;
// Stable-width Copy button: "Copied" with a check appears only after clipboard
// success and resets after 1.5s; a failure stays actionable as "Copy".
export function CopyButton({
  text,
  label,
  onCopy,
  generatedLabels = false,
}: {
  text: string;
  label: string;
  onCopy: CopyHandler;
  // For documents whose text nodes are used for selections and annotations.
  generatedLabels?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <Button
      aria-label={label}
      title={generatedLabels ? label : text}
      onClick={async () => {
        // A handler that throws is a failed copy, like one that returns false.
        const ok = await Promise.resolve()
          .then(() => onCopy(text))
          .catch(() => false);
        clearTimeout(timer.current);
        if (ok === false) return setCopied(false);
        setCopied(true);
        timer.current = setTimeout(() => setCopied(false), resetAfter);
      }}
    >
      <span className={styles.copy}>
        <span data-hidden={copied} data-label={generatedLabels ? "Copy" : undefined}>
          {!generatedLabels && "Copy"}
        </span>
        <span data-hidden={!copied} aria-hidden={!copied} data-label={generatedLabels ? "Copied" : undefined}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.check}>
            <path d="M3 8.5l3 3 7-7" />
          </svg>
          {!generatedLabels && "Copied"}
        </span>
      </span>
    </Button>
  );
}
