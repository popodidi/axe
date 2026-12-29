/**
 * The chrome strip (title-bar.module.css): the window frame's top band,
 * level with the macOS traffic lights, that drags the window. It holds the
 * app's controls: ⌘K search at the start; the profile, the Portal, the
 * theme toggle and the companion's dock toggle at the end; one-line banners
 * in the middle (activation-banner.module.css). On every screen, First-Run
 * (no controls) and the main window alike.
 */
import { actionIcons } from "@axe-os/tokens";
import { IconShapes } from "@axe-os/ui";
import type { CommandId } from "../../shared/commands";
import styles from "./title-bar.module.css";

export function TitleBar({
  start,
  middle,
  end,
  fullscreen = false,
  trafficLightsInset = true,
}: {
  start?: React.ReactNode;
  middle?: React.ReactNode;
  end?: React.ReactNode;
  fullscreen?: boolean;
  trafficLightsInset?: boolean;
}) {
  return (
    <header
      className={styles.bar}
      data-testid="title-bar"
      data-fullscreen={fullscreen ? "true" : undefined}
      data-traffic-lights-inset={trafficLightsInset ? "true" : "false"}
    >
      <div className={styles.group}>{start}</div>
      <div className={styles.middle}>{middle}</div>
      <div className={styles.group}>{end}</div>
    </header>
  );
}

/** A quiet icon button in the strip. */
export function ChromeButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
  testId,
  command,
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
  testId?: string;
  command: CommandId;
}) {
  return (
    <button
      data-command={command}
      type="button"
      className={styles.button}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {children}
    </button>
  );
}

const Svg = ({ children }: { children: React.ReactNode }) => (
  <svg className={styles.glyph} viewBox="0 0 16 16" aria-hidden>
    {children}
  </svg>
);

export const SearchGlyph = () => (
  <Svg>
    <IconShapes icon={actionIcons.search} />
  </Svg>
);
export const SunGlyph = () => (
  <Svg>
    <circle cx="8" cy="8" r="2.25" />
    <path d="M8 1.75v1.5M8 12.75v1.5M14.25 8h-1.5M3.25 8h-1.5M12.4 3.6l-1.06 1.06M4.66 11.34 3.6 12.4M12.4 12.4l-1.06-1.06M4.66 4.66 3.6 3.6" />
  </Svg>
);
export const MoonGlyph = () => (
  <Svg>
    <path d="M12.75 9.85A5.25 5.25 0 0 1 6.15 3.25a5.25 5.25 0 1 0 6.6 6.6Z" />
  </Svg>
);
/** Docked on `side`: a window with a pane on that side. */
export const DockGlyph = ({ side }: { side: "left" | "right" }) => (
  <Svg>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.5" />
    <path d={side === "left" ? "M6 2.75v10.5" : "M10 2.75v10.5"} />
  </Svg>
);
/** Left sidebar toggle (full-area mode). */
export const SidebarGlyph = () => (
  <Svg>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.5" />
    <path d="M6 2.75v10.5" />
    <path d="M3.4 5.75h1.2M3.4 8h1.2M3.4 10.25h1.2" />
  </Svg>
);
/** The maximize / minimize pair (16-unit viewBox), shared with the thread bar's focus button. */
export const EXPAND_PATH = "M9.5 3.25h3.25V6.5M12.75 3.25 8.75 7.25M6.5 12.75H3.25V9.5M3.25 12.75l4-4";
export const RESTORE_PATH = "M10.25 2.75V6h3.25M13.5 2.75 10.25 6M5.75 13.25V10H2.5M2.5 13.25 5.75 10";
/** Full area expand glyph (⌘⇧F). */
export const ExpandGlyph = () => (
  <Svg>
    <path d={EXPAND_PATH} />
  </Svg>
);
/** Exit full area to side chat glyph (⌘⇧F). */
export const RestoreGlyph = () => (
  <Svg>
    <path d={RESTORE_PATH} />
  </Svg>
);
/** Collapse companion to HUD pill glyph (—). */
export const CollapseGlyph = () => (
  <Svg>
    <path d="M3.5 8h9" />
  </Svg>
);
/** Subtle vertical divider between utility controls and the layout control group. */
export const ChromeDivider = () => <span className={styles.divider} aria-hidden="true" />;
