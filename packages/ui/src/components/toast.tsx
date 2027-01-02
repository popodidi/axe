"use client";
import { Toast as BaseToast } from "@base-ui/react/toast";
import { useMemo, type ReactNode } from "react";
import { Button } from "./button";
import styles from "./toast.module.css";

export type ToastKind = "info" | "success" | "error";

/** At most this many toasts show; older ones leave the stack. */
export const TOAST_LIMIT = 3;
/** Auto-dismiss after this long, paused while the stack is hovered or focused. */
export const TOAST_TIMEOUT_MS = 4000;

function Icon({ kind }: { kind: ToastKind }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
      {kind === "success" && <path d="M3 8.5l3 3 7-7" />}
      {kind === "error" && <path d="M8 4.5v4M8 11v.5M8 1.5l6.5 12h-13z" />}
      {kind === "info" && <path d="M8 7v4.5M8 4.5V5M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z" />}
    </svg>
  );
}

function Stack({ errorAction }: { errorAction?: ReactNode }) {
  const { toasts } = BaseToast.useToastManager();
  return (
    <BaseToast.Portal>
      <BaseToast.Viewport className={styles.viewport}>
        {toasts.map((t) => (
          <BaseToast.Root key={t.id} toast={t} className={styles.toast} data-kind={t.type}>
            <Icon kind={(t.type as ToastKind) || "info"} />
            <BaseToast.Content className={styles.content}>
              <BaseToast.Title className={styles.title} />
              <BaseToast.Description className={styles.description} />
            </BaseToast.Content>
            {t.actionProps && (
              <BaseToast.Action
                className={styles.action}
                render={<Button variant="ghost" size="sm" />}
              />
            )}
            {t.type === "error" && errorAction}
            <BaseToast.Close
              aria-label="Dismiss"
              className={styles.close}
              render={<Button variant="ghost" icon />}
            >
              <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.icon}>
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </BaseToast.Close>
          </BaseToast.Root>
        ))}
      </BaseToast.Viewport>
    </BaseToast.Portal>
  );
}

/**
 * The app-wide toast stack (plan §4.1): bottom right on desktop, top center
 * on a phone, at most 3, above dialogs (--z-toast). Info and success are
 * announced politely, errors assertively. Wrap the app once.
 */
export function ToastProvider({ children, errorAction }: { children: ReactNode; /** A button that every error toast gets, before Dismiss. */ errorAction?: ReactNode }) {
  return (
    <BaseToast.Provider limit={TOAST_LIMIT} timeout={TOAST_TIMEOUT_MS}>
      {children}
      <Stack errorAction={errorAction} />
    </BaseToast.Provider>
  );
}

export type ToastAction = {
  label: string;
  onClick: () => void;
};

export type ToastOptions = {
  /** What it is about. A newer toast about the same thing takes the place of the last. */
  id?: string;
  /** Custom auto-dismiss timeout in ms (defaults to `TOAST_TIMEOUT_MS`). */
  timeout?: number;
  /** Optional inline action button (e.g. Undo). */
  action?: ToastAction;
};

export type ToastAbout = string | ToastOptions;

export type ToastApi = {
  /** `about`: what it is about, or options (`{ id, timeout, action }`). */
  show: (kind: ToastKind, title: ReactNode, description?: ReactNode, about?: ToastAbout) => string;
  info: (title: ReactNode, description?: ReactNode, about?: ToastAbout) => string;
  success: (title: ReactNode, description?: ReactNode, about?: ToastAbout) => string;
  error: (title: ReactNode, description?: ReactNode, about?: ToastAbout) => string;
  dismiss: (id: string) => void;
};

/** Push toasts onto the stack from inside a ToastProvider. */
export function useToast(): ToastApi {
  const manager = BaseToast.useToastManager();
  return useMemo(() => {
    const show = (kind: ToastKind, title: ReactNode, description?: ReactNode, about?: ToastAbout) => {
      const opts: ToastOptions = typeof about === "string" ? { id: about } : (about ?? {});
      return manager.add({
        ...(opts.id === undefined ? {} : { id: opts.id }),
        ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
        ...(opts.action
          ? {
              actionProps: {
                children: opts.action.label,
                onClick: opts.action.onClick,
              },
            }
          : {}),
        type: kind,
        title,
        description,
        priority: kind === "error" ? "high" : "low",
      });
    };
    return {
      show,
      info: (t, d, about) => show("info", t, d, about),
      success: (t, d, about) => show("success", t, d, about),
      error: (t, d, about) => show("error", t, d, about),
      dismiss: (id) => manager.close(id),
    };
  }, [manager]);
}
