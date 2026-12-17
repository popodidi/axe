/**
 * The chrome strip (title-bar.module.css): the window frame's top band,
 * level with the macOS traffic lights, that drags the window. It holds the
 * app's controls: ⌘K search at the start; the profile, the Portal, the
 * theme toggle and the companion's dock toggle at the end; one-line banners
 * in the middle (activation-banner.module.css). On every screen, First-Run
 * (no controls) and the main window alike.
 */
import styles from "./title-bar.module.css";

export function TitleBar({ start, middle, end }: { start?: React.ReactNode; middle?: React.ReactNode; end?: React.ReactNode }) {
  return (
    <header className={styles.bar} data-testid="title-bar">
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
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <button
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
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.25 10.25 13.5 13.5" />
  </Svg>
);
export const PortalGlyph = () => (
  <Svg>
    <path d="M6.5 3.5h-3v9h9v-3M9 2.5h4.5V7M13.5 2.5 7.5 8.5" />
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
/** Floating: a window with a card in it. */
export const FloatGlyph = () => (
  <Svg>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2.5" />
    <rect x="5" y="6" width="6" height="4.5" rx="1" />
  </Svg>
);
