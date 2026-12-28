"use client";
import { Menu } from "@base-ui/react/menu";
import { useContext, type ReactElement, type ReactNode } from "react";
import { Button } from "./button";
import { cx } from "./cx";
import { layer, LayerHost } from "./dialog";
import floating from "./popover.module.css";
import styles from "./action-menu.module.css";

export type ActionItem =
  | {
      label: ReactNode;
      /** `e` has the modifier keys held with the click or Enter. */
      onSelect: (e: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">) => void;
      disabled?: boolean;
      /** Destructive: shown last, after a separator, in the danger role. */
      danger?: boolean;
      /** Keeps the menu open after the item runs (default: closes). */
      keepOpen?: boolean;
    }
  | "separator";

function MoreIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
      <circle cx="3.5" cy="8" r="1" />
      <circle cx="8" cy="8" r="1" />
      <circle cx="12.5" cy="8" r="1" />
    </svg>
  );
}

/**
 * Overflow menu (plan §4.1) behind a `...` ghost icon button (or `trigger`):
 * WAI-ARIA menu keys (ArrowUp/Down, Home/End, typeahead, Enter/Space, Esc
 * returns focus to the trigger), an optional separator, danger items last.
 */
export function ActionMenu({
  label,
  items,
  trigger,
  align = "end",
  className,
}: {
  /** The trigger's accessible name, e.g. "Task actions". */
  label: string;
  items: ActionItem[];
  trigger?: ReactElement;
  align?: "start" | "center" | "end";
  className?: string;
}) {
  const host = useContext(LayerHost) ?? undefined;
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={label}
        render={
          trigger ?? (
            <Button variant="ghost" icon>
              <MoreIcon />
            </Button>
          )
        }
      />
      <Menu.Portal container={host}>
        <Menu.Positioner className={floating.positioner} align={align} sideOffset={4}>
          <Menu.Popup className={cx(floating.float, styles.menu, className)} {...layer}>
            {items.map((item, i) =>
              item === "separator" ? (
                <Menu.Separator key={i} className={styles.separator} />
              ) : (
                <Menu.Item
                  key={i}
                  className={styles.item}
                  data-danger={item.danger || undefined}
                  disabled={item.disabled}
                  closeOnClick={!item.keepOpen}
                  onClick={item.onSelect}
                >
                  {item.label}
                </Menu.Item>
              ),
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
