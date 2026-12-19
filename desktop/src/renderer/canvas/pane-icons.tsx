/**
 * Coherent currentColor SVG icon family for canvas pane headers and browser
 * chrome controls.
 *
 * 16x16 logical viewBox, ~11.5px optical ink box centered at (8, 8), unified
 * 1.4px rounded strokes matching Axe Desktop's Quiet chrome grammar:
 * - Split Right / Split Down share the same 11.5x10.5 rounded window frame
 *   with a crisp axis divider and subtle 14% fill on the new-pane half so
 *   split orientation reads immediately at a glance.
 * - Zoom / Restore use balanced opposing diagonal arrows.
 * - Close uses a centered X matched to the same optical weight.
 * - Browser Back / Forward / Reload / External Open / HTTPS / HTTP share the
 *   exact same viewBox and stroke language.
 */
import type { ReactNode } from "react";

function PaneIcon({
  className,
  strokeWidth = 1.4,
  children,
}: {
  className?: string;
  strokeWidth?: number;
  children: ReactNode;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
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
      <rect x="8.5" y="3.5" width="4.5" height="9" rx="1" fill="currentColor" fillOpacity="0.14" stroke="none" />
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.25" />
      <path d="M8 2.75v10.5" />
    </PaneIcon>
  );
}

export function SplitDownIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <rect x="3" y="8.5" width="10" height="4" rx="1" fill="currentColor" fillOpacity="0.14" stroke="none" />
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.25" />
      <path d="M2.25 8h11.5" />
    </PaneIcon>
  );
}

export function ZoomExpandIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M9.75 3H13v3.25" />
      <path d="M13 3 9.25 6.75" />
      <path d="M6.25 13H3V9.75" />
      <path d="M3 13 6.75 9.25" />
    </PaneIcon>
  );
}

export function ZoomRestoreIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M9.25 3.5V6.75H12.5" />
      <path d="M13 3 9.25 6.75" />
      <path d="M6.75 12.5V9.25H3.5" />
      <path d="M3 13 6.75 9.25" />
    </PaneIcon>
  );
}

export function ReadingModeIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.25" />
      <path d="M5 6.25h6" />
      <path d="M5 9.25h4.25" />
    </PaneIcon>
  );
}

export function CloseIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M4.5 4.5 11.5 11.5" />
      <path d="M11.5 4.5 4.5 11.5" />
    </PaneIcon>
  );
}

export function MoreIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <circle cx="4" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12" cy="8" r="1" fill="currentColor" stroke="none" />
    </PaneIcon>
  );
}

export function BackIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M9.75 3.75 5.5 8l4.25 4.25" />
    </PaneIcon>
  );
}

export function ForwardIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M6.25 3.75 10.5 8l-4.25 4.25" />
    </PaneIcon>
  );
}

export function ReloadIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M12.35 8a4.35 4.35 0 1 1-1.1-2.9" />
      <path d="M12.5 3.1v2.35h-2.35" />
    </PaneIcon>
  );
}

export function ExternalOpenIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className}>
      <path d="M5 11 11.5 4.5" />
      <path d="M6.75 4.5h4.75v4.75" />
    </PaneIcon>
  );
}

export function HttpsIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className} strokeWidth={1.35}>
      <rect x="3.75" y="7.25" width="8.5" height="5.75" rx="1.5" />
      <path d="M5.75 7.25V5.5a2.25 2.25 0 0 1 4.5 0v1.75" />
    </PaneIcon>
  );
}

export function HttpIcon({ className }: { className?: string }) {
  return (
    <PaneIcon className={className} strokeWidth={1.25}>
      <circle cx="8" cy="8" r="4.75" />
      <path d="M3.5 8h9" />
      <ellipse cx="8" cy="8" rx="2.1" ry="4.75" />
    </PaneIcon>
  );
}
