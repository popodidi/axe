/**
 * Collapsed parts whose text is not in the page: find counts the matches in
 * them and opens the one it goes to. (`<details>` needs none of this.)
 */
import { useLayoutEffect, useRef, type RefObject } from "react";

export type Fold = {
  text: () => string;
  open: () => void;
  /** Once open, the element with the text, when something else comes first. */
  shown?: () => Element | null | undefined;
};

const folds = new WeakMap<Element, Fold>();

export const foldAt = (el: Element): Fold | undefined => folds.get(el);

/** `ref` is the control that opens it: the text comes right after. `text` null: open, or nothing in it. */
export function useFindFold(ref: RefObject<Element | null>, text: (() => string) | null, open: () => void, shown?: Fold["shown"]): void {
  const now = useRef({ text, open, shown });
  useLayoutEffect(() => {
    now.current = { text, open, shown };
  });
  const folded = text !== null;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !folded) return;
    folds.set(el, { text: () => now.current.text?.() ?? "", open: () => now.current.open(), shown: () => now.current.shown?.() });
    return () => void folds.delete(el);
  }, [ref, folded]);
}
