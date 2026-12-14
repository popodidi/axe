import type { ComponentProps } from "react";
import { cx } from "./cx";
import styles from "./button.module.css";
export type ButtonProps = ComponentProps<"button"> & {
  // danger: the destructive confirm in an AlertDialog (plan §4.2
  // --action-danger-*), never a row action.
  variant?: "primary" | "secondary" | "ghost" | "link" | "nav" | "danger";
  // Compact by default (docs/design/dashboard.md "Compact defaults"); md is opt-in for a
  // prominent standalone action. Link and nav variants size themselves.
  size?: "md" | "sm";
  // Small icon-only control: optional .98 press feedback (brand guide).
  icon?: boolean;
  // Loading: the label stays (transparent, still its accessible name) under a
  // spinner, so the width never changes; the button is inert and aria-busy
  // while it lasts.
  busy?: boolean;
};
export function Button({
  variant = "secondary",
  size = "sm",
  icon = false,
  busy = false,
  className,
  type = "button",
  children,
  disabled,
  onClick,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        styles.button,
        styles[variant],
        size === "sm" && variant !== "link" && variant !== "nav" && styles.sm,
        icon && styles.icon,
        className,
      )}
      disabled={disabled}
      aria-busy={busy || undefined}
      data-busy={busy || undefined}
      onClick={busy ? (e) => e.preventDefault() : onClick}
      {...props}
    >
      {busy ? <span className={styles.label}>{children}</span> : children}
    </button>
  );
}
