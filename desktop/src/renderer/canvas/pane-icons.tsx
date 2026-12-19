/**
 * Coherent currentColor SVG icon family for canvas pane header controls.
 *
 * 16x16 logical viewBox, ~12px optical ink box, consistent fine rounded
 * strokes matching Axe Desktop's quiet chrome grammar:
 * - Split Right / Split Down share the exact same rounded landscape frame
 *   (12x9 logical px, neither half filled); only the centered divider axis changes.
 * - Zoom / Restore use opposing diagonal arrows.
 * - Close uses a balanced X centered in the same optical box.
 */
import type { ReactNode } from "react";

function PaneIcon({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function SplitRightIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <rect x="2" y="3.5" width="12" height="9" rx="2" />
      <path d="M8 3.5v9" />
    </PaneIcon>
  );
}

export function SplitDownIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <rect x="2" y="3.5" width="12" height="9" rx="2" />
      <path d="M2 8h12" />
    </PaneIcon>
  );
}

export function ZoomExpandIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M9.5 3.25h3.25V6.5" />
      <path d="M12.75 3.25 9 7" />
      <path d="M6.5 12.75H3.25V9.5" />
      <path d="M3.25 12.75 7 9" />
    </PaneIcon>
  );
}

export function ZoomRestoreIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M9.25 3.75v3h3" />
      <path d="M12.75 3.25 9.25 6.75" />
      <path d="M6.75 12.25v-3h-3" />
      <path d="M3.25 12.75 6.75 9.25" />
    </PaneIcon>
  );
}

export function ReadingModeIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <rect x="2" y="3.5" width="12" height="9" rx="2" />
      <path d="M5 6.5h6" />
      <path d="M5 9.5h4.5" />
    </PaneIcon>
  );
}

export function CloseIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M4.25 4.25 11.75 11.75" />
      <path d="M11.75 4.25 4.25 11.75" />
    </PaneIcon>
  );
}
