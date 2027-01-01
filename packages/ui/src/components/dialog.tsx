"use client";
import { AlertDialog as BaseAlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { createContext, useContext, useState, type ReactNode, type RefObject } from "react";
import { Button } from "./button";
import { cx } from "./cx";
import { Alert } from "./feedback";
import styles from "./dialog.module.css";

type Shared = {
  open: boolean;
  /** Called with false on Esc, the close button or (Dialog only) an outside press. */
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  /** A busy dialog ignores Esc and outside presses until the write settles. */
  busy?: boolean;
  /** Focused when the dialog opens (default: the first focusable element). */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Focused when it closes (default: the element that opened it). Pass the
   * opener when the dialog's content changes while open, or a function that
   * picks it at close (`true`: the default). */
  finalFocus?: RefObject<HTMLElement | null> | (() => HTMLElement | boolean | null);
  className?: string;
};

/**
 * Marks an open modal or menu layer, so app-level keyboard handlers can step
 * aside while one is open (Esc closes the topmost layer only): see
 * `layerOpen()`.
 */
export const layer = { "data-axe-layer": "" } as const;

/**
 * Where popovers, tooltips and menus opened from inside a dialog portal to:
 * the dialog's viewport, so they stack in its layer (--z-dialog) above the
 * popup instead of under it at --z-popover on the page, and stay in the
 * dialog's portal (not hidden from assistive tech by its modal focus).
 */
export const LayerHost = createContext<HTMLElement | null>(null);

/** Whether a dialog, alert dialog, popover or menu is open on the page. */
export function layerOpen(doc: Document = document) {
  return !!doc.querySelector("[data-axe-layer]");
}

/** Whether the enclosing Dialog is busy: its `DialogClose` marks itself unavailable. */
const DialogBusy = createContext(false);

/**
 * The close control for a `frame` Dialog (Esc, focus return as any close).
 * While the dialog is busy it is aria-disabled (still focusable, so focus
 * stays inside) and dimmed, as the plain dialog's X; the dialog refuses the close.
 */
export function DialogClose({ label = "Close", children }: { label?: string; children?: ReactNode }) {
  const busy = useContext(DialogBusy);
  return (
    <BaseDialog.Close
      aria-label={children ? undefined : label}
      aria-disabled={busy || undefined}
      className={styles.frameClose}
      render={<Button variant={children ? "secondary" : "ghost"} icon={!children} />}
    >
      {children ?? <CloseIcon />}
    </BaseDialog.Close>
  );
}

function CloseIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/**
 * Modal dialog (plan §4.1): opaque overlay surface over the --backdrop, focus
 * trapped inside, Esc or the close button closes it (not while busy), focus
 * returns to the element that opened it. `footer` holds the actions; on a
 * phone the dialog docks to the bottom with full-width 44px buttons.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  busy = false,
  wide = false,
  frame = false,
  initialFocus,
  finalFocus,
  onClosed,
  className,
}: Shared & {
  footer?: ReactNode;
  /** After the close transition: reset content here, not on close, so a
   * closing dialog never flashes (or focuses) its next content. */
  onClosed?: () => void;
  wide?: boolean;
  /**
   * A full-height wide viewer (the run log) that lays out its own header and
   * body: `children` fill the popup, `title` (a string) is its accessible
   * name, and the consumer renders its own close control (a `DialogClose`).
   */
  frame?: boolean;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <BaseDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
      onOpenChangeComplete={(next) => !next && onClosed?.()}
    >
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={styles.backdrop} />
        <BaseDialog.Viewport ref={setHost} className={styles.viewport}>
          <LayerHost.Provider value={host}>
          <BaseDialog.Popup
            className={cx(styles.dialog, wide && styles.wide, frame && styles.frame, className)}
            initialFocus={initialFocus}
            finalFocus={finalFocus}
            aria-busy={busy || undefined}
            aria-label={frame && typeof title === "string" ? title : undefined}
            {...layer}
          >
            {frame ? (
              <DialogBusy.Provider value={busy}>{children}</DialogBusy.Provider>
            ) : (
              <>
            <header className={styles.head}>
              <BaseDialog.Title className={styles.title}>{title}</BaseDialog.Title>
              {description && (
                <BaseDialog.Description className={styles.description}>
                  {description}
                </BaseDialog.Description>
              )}
            </header>
            {/* Busy: aria-disabled, not disabled, so a focused close button
                keeps focus inside the dialog; the dialog refuses the close. */}
            <BaseDialog.Close
              className={styles.close}
              aria-label="Close"
              aria-disabled={busy || undefined}
              render={<Button variant="ghost" icon />}
            >
              <CloseIcon />
            </BaseDialog.Close>
            {children !== undefined && <div className={styles.body}>{children}</div>}
            {footer && <footer className={styles.footer}>{footer}</footer>}
              </>
            )}
          </BaseDialog.Popup>
          </LayerHost.Provider>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

/**
 * Confirm a consequential write (plan §4.1): role="alertdialog", no outside
 * press dismissal, Cancel first and the confirm last. `onConfirm` runs the
 * write: while it is pending the dialog is busy (Esc and Cancel do nothing,
 * the confirm shows a spinner at the same width); success closes it, a thrown
 * error stays inside as an alert and the dialog stays open to retry.
 */
export function AlertDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  onConfirm,
  confirmDisabled = false,
  danger = true,
  errorText = (e) => (e instanceof Error ? e.message : String(e)),
  initialFocus,
  finalFocus,
  className,
}: Omit<Shared, "busy"> & {
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => Promise<unknown> | unknown;
  confirmDisabled?: boolean;
  danger?: boolean;
  errorText?: (error: unknown) => string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const change = (next: boolean) => {
    if (!next && busy) return;
    if (!next) setError(null);
    onOpenChange(next);
  };
  return (
    <BaseAlertDialog.Root open={open} onOpenChange={change}>
      <BaseAlertDialog.Portal>
        <BaseAlertDialog.Backdrop className={styles.backdrop} />
        <BaseAlertDialog.Viewport ref={setHost} className={styles.viewport}>
          <LayerHost.Provider value={host}>
          <BaseAlertDialog.Popup
            className={cx(styles.dialog, className)}
            initialFocus={initialFocus}
            finalFocus={finalFocus}
            aria-busy={busy || undefined}
            {...layer}
          >
            <header className={styles.head}>
              <BaseAlertDialog.Title className={styles.title}>{title}</BaseAlertDialog.Title>
              {description && (
                // A div: what it says may be a block and a list, not only a paragraph.
                <BaseAlertDialog.Description render={<div />} className={styles.description}>
                  {description}
                </BaseAlertDialog.Description>
              )}
            </header>
            {(children !== undefined || error) && (
              <div className={styles.body}>
                {children}
                {error && <Alert>{error}</Alert>}
              </div>
            )}
            <footer className={styles.footer}>
              <Button size="md" disabled={busy} onClick={() => change(false)}>
                {cancelLabel}
              </Button>
              <Button
                size="md"
                variant={danger ? "danger" : "primary"}
                busy={busy}
                // aria-disabled, not disabled: a confirm the caller turns off
                // while it holds focus (mid-write) keeps focus in the dialog.
                aria-disabled={confirmDisabled || undefined}
                onClick={async () => {
                  if (confirmDisabled) return;
                  setBusy(true);
                  setError(null);
                  try {
                    await onConfirm();
                    setBusy(false);
                    onOpenChange(false);
                  } catch (e) {
                    setBusy(false);
                    setError(errorText(e));
                  }
                }}
              >
                {confirmLabel}
              </Button>
            </footer>
          </BaseAlertDialog.Popup>
          </LayerHost.Provider>
        </BaseAlertDialog.Viewport>
      </BaseAlertDialog.Portal>
    </BaseAlertDialog.Root>
  );
}
