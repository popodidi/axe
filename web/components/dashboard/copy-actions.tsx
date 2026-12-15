"use client";
// Copy with feedback, shared by every item pane: a toast says it worked, or
// that the user should select the text (plain-http portals, lib/clipboard.ts).
// The panes' copy-only ActionMenu (link, name, command…) is the one place
// an item offers copies; the portal stays read-only.
import { useCallback } from "react";
import { ActionMenu, useToast } from "../ui";
import { copyText } from "../../lib/clipboard";
import { routeParams, routeUrl } from "../../lib/route";

/** Copies `text`, then toasts "Copied" or how to copy by hand; true on success. */
export function useCopy() {
  const toast = useToast();
  return useCallback(
    async (text: string) => {
      if (await copyText(text)) {
        toast.success("Copied");
        return true;
      }
      toast.error("Copy failed; select the text");
      return false;
    },
    [toast],
  );
}

/** An absolute link to `view` with `param` = `value`, keeping the `server` choice. */
export function itemLink(view: string, param: string, value: string) {
  const server = routeParams().get("server");
  const p = new URLSearchParams([
    ["view", view],
    [param, value],
    ...(server ? [["server", server]] : []),
  ]);
  return window.location.origin + routeUrl(p);
}

/** A pane's copy-only menu: each item copies its text (computed on select). */
export function CopyMenu({ label, items }: { label: string; items: { label: string; text: () => string }[] }) {
  const copy = useCopy();
  return (
    <ActionMenu label={label} items={items.map((i) => ({ label: i.label, onSelect: () => void copy(i.text()) }))} />
  );
}
