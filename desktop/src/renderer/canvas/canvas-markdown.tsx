/** Markdown in canvas panes: links by the click rule (link-router.ts), images from the store. */
import { useCallback, useMemo } from "react";
import type { Components } from "react-markdown";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { useAxe } from "../api";
import { linkOptions } from "../link-router";
import { useLinkDispatch } from "./link-context";
import { canvasMarkdownImg } from "./markdown-media";

export function useCanvasMarkdown() {
  const api = useAxe();
  const links = useLinkDispatch();
  const openHref = useCallback(
    (href: string | undefined, e: LinkModifiers) => {
      if (!href) return;
      if (links) void links.openLink(href, linkOptions(e));
      else void api.openExternal(href);
    },
    [api, links],
  );
  const mdComponents = useMemo<Components>(
    () => ({
      a: ({ href, children, ...rest }) => (
        <a data-command="link.open"
          data-control="link"
          data-link={(rest as { "data-link"?: string })["data-link"]}
          href={href}
          onClick={(e) => {
            e.preventDefault();
            openHref(href, e);
          }}
        >
          {children}
        </a>
      ),
      img: canvasMarkdownImg,
    }),
    [openHref],
  );
  return { openHref, mdComponents };
}
