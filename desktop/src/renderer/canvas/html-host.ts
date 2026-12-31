/**
 * How a stored HTML page (`HtmlDoc`, `HtmlFrame`) sits in the app: Main serves
 * its frame with its own CSP (`axe-html:`), and its links follow the click
 * rule (link-router.ts). A link the app cannot open shows as text.
 */
import { useLayoutEffect, useMemo, useRef } from "react";
import type { HtmlFrameHost } from "@axe-os/ui";
import { useAxe } from "../api";
import { linkOptions, parseAppLink } from "../link-router";
import { useLinkDispatch } from "./link-context";

export function useHtmlFrameHost(): HtmlFrameHost {
  const api = useAxe();
  const links = useLinkDispatch();
  const now = useRef(links);
  useLayoutEffect(() => {
    now.current = links;
  });
  return useMemo(
    () => ({
      src: api.htmlFrameUrl,
      opens: (href) => parseAppLink(href).kind !== "denied",
      openLink: (href, held) => {
        if (now.current) void now.current.openLink(href, linkOptions(held));
        else void api.openExternal(href);
      },
      findMarks: () => {
        const css = getComputedStyle(document.documentElement);
        const token = (name: string) => css.getPropertyValue(name).trim();
        return { match: token("--find-match-bg"), current: token("--find-current-bg"), ink: token("--find-current-ink") };
      },
      menu: (href, media) => void now.current?.linkMenu?.(href, media ? { clicked: true } : {}),
    }),
    [api],
  );
}
