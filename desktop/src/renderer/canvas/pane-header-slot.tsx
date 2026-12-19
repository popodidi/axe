/**
 * Shared canvas pane header extension slot (`PaneHeaderSlot`).
 *
 * Allows a bundled preset (such as `axe.browser`) to project pane-specific
 * primary controls (navigation + address bar) and extra right-side actions
 * (external-open escape) directly into the shared canvas `<header>` without
 * duplicating chrome or replacing common pane management controls.
 */
import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type PaneHeaderSlotContextValue = {
  primaryEl: HTMLDivElement | null;
  extraActionsEl: HTMLDivElement | null;
  setHasCustomPrimary: (active: boolean) => void;
  setHasExtraActions: (active: boolean) => void;
};

export const PaneHeaderSlotContext = createContext<PaneHeaderSlotContextValue | null>(null);

export function PaneHeaderSlot({
  primary,
  extraActions,
}: {
  primary?: ReactNode;
  extraActions?: ReactNode;
}) {
  const ctx = useContext(PaneHeaderSlotContext);
  const hasPrimary = primary !== undefined && primary !== null;
  const hasExtra = extraActions !== undefined && extraActions !== null;

  useLayoutEffect(() => {
    if (!ctx) return;
    ctx.setHasCustomPrimary(hasPrimary);
    return () => ctx.setHasCustomPrimary(false);
  }, [ctx, hasPrimary]);

  useLayoutEffect(() => {
    if (!ctx) return;
    ctx.setHasExtraActions(hasExtra);
    return () => ctx.setHasExtraActions(false);
  }, [ctx, hasExtra]);

  if (!ctx) return null;

  return (
    <>
      {hasPrimary && ctx.primaryEl ? createPortal(primary, ctx.primaryEl) : null}
      {hasExtra && ctx.extraActionsEl ? createPortal(extraActions, ctx.extraActionsEl) : null}
    </>
  );
}
