"use client";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { useContext, type ReactElement, type ReactNode } from "react";
import { cx } from "./cx";
import { layer, LayerHost } from "./dialog";
import styles from "./popover.module.css";

type Side = "top" | "bottom" | "left" | "right";

/**
 * Floating detail panel (plan §4.1): opaque overlay surface, subtle border,
 * the popover shadow; it opens on click (or hover with `openOnHover`), flips
 * to the side that fits the viewport without scrolling the page, and closes
 * on Esc, an outside press or a second click. `trigger` is the element that
 * opens it (a button by default; pass `nativeButton={false}` for another
 * element).
 */
export function Popover({
  trigger,
  title,
  children,
  side = "bottom",
  openOnHover = false,
  nativeButton = true,
  className,
}: {
  trigger: ReactElement;
  title?: ReactNode;
  children: ReactNode;
  side?: Side;
  openOnHover?: boolean;
  nativeButton?: boolean;
  className?: string;
}) {
  const host = useContext(LayerHost) ?? undefined;
  return (
    <BasePopover.Root>
      <BasePopover.Trigger
        render={trigger}
        nativeButton={nativeButton}
        openOnHover={openOnHover}
        delay={openOnHover ? 400 : undefined}
      />
      <BasePopover.Portal container={host}>
        <BasePopover.Positioner className={styles.positioner} side={side} sideOffset={4}>
          <BasePopover.Popup className={cx(styles.float, styles.popover, className)} {...layer}>
            {title && <BasePopover.Title className={styles.title}>{title}</BasePopover.Title>}
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

/**
 * A readout Popover anchored to an element the caller tracks (a chart
 * point on hover or keyboard focus): it never takes focus, so arrow keys
 * keep moving through the points; Esc or an outside press calls `onClose`.
 * Not a layer (`layerOpen()`): a hover readout never holds the keyboard.
 */
export function AnchoredPopover({
  anchor,
  title,
  children,
  onClose,
  side = "top",
}: {
  anchor: Element | null;
  title?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  side?: Side;
}) {
  const host = useContext(LayerHost) ?? undefined;
  return (
    <BasePopover.Root open={!!anchor} onOpenChange={(open) => !open && onClose()}>
      <BasePopover.Portal container={host}>
        <BasePopover.Positioner className={styles.positioner} anchor={anchor} side={side} sideOffset={4}>
          <BasePopover.Popup
            className={cx(styles.float, styles.popover, styles.readout)}
            initialFocus={false}
            finalFocus={false}
          >
            {title && <BasePopover.Title className={styles.title}>{title}</BasePopover.Title>}
            {children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

/** Rows of a Popover: a label and a tabular value. */
export function PopoverRow({ label, value }: { label: ReactNode; value: ReactNode }) {
  return (
    <div className={styles.row}>
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

/**
 * Wrap the app once: tooltips share a 400ms pointer delay, and moving between
 * tooltips skips it.
 */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return <BaseTooltip.Provider delay={400}>{children}</BaseTooltip.Provider>;
}

/**
 * Supplementary label for an icon button or an ellipsized cell (plan §4.1):
 * after a 400ms pointer delay, at once on keyboard focus, Esc dismisses it.
 * Never the only place critical information lives (touch has no hover).
 * `children` is the one element it describes.
 */
export function Tooltip({
  content,
  children,
  side = "top",
}: {
  content: ReactNode;
  children: ReactElement;
  side?: Side;
}) {
  const host = useContext(LayerHost) ?? undefined;
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal container={host}>
        <BaseTooltip.Positioner className={styles.positioner} side={side} sideOffset={4}>
          <BaseTooltip.Popup className={cx(styles.float, styles.tooltip)} role="tooltip">
            {content}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
