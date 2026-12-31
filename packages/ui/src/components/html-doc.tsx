"use client";
// A stored HTML file as its rendered page, for the portal and Axe Desktop:
// `HtmlFrame` is the sandboxed frame (lib/html-frame.ts cleans the markup),
// `HtmlDoc` adds the Rendered | Source switch.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TocEntry } from "../lib/doc-toc";
import { frameFind, type FindMarks, type HtmlFind } from "../lib/frame-find";
import { frameNonce, prepareHtml } from "../lib/html-frame";
import { Tabs } from "./tabs";
import styles from "./html-doc.module.css";

// A rendered HTML doc's contents: its entries, the one in view in the
// frame, and a jump into the frame.
export type HtmlToc = { entries: TocEntry[]; active: string; jump: (id: string) => void };

type Modifiers = { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean };

/** An app that shows the frame inside its own window (Axe Desktop). Keep it stable: a new one draws the page again. */
export type HtmlFrameHost = {
  /**
   * Where the app serves `frameShell(nonce)` under `frameCsp(nonce)`: a
   * srcdoc frame would inherit the app's own CSP, which refuses the frame's
   * scripts. Undefined where there is no such CSP: a srcdoc frame.
   */
  src: (nonce: string) => string | undefined;
  /** Whether `openLink` can open this link; one it cannot is shown as text. */
  opens: (href: string) => boolean;
  openLink: (href: string, modifiers: Modifiers) => void;
  /** A right-click on a link, or on a picture, video or sound (`media`), which may be in one. */
  menu?: (href: string | undefined, media: boolean) => void;
  /** The colors of find's marks now. */
  findMarks: () => FindMarks;
};

type FrameMessage = Partial<Modifiers> & {
  axeFrame?: string;
  axeToc?: string;
  height?: number;
  top?: number;
  id?: string;
  href?: string;
  media?: boolean;
  key?: string;
  code?: string;
  repeat?: boolean;
};

/** Brings the frame into view, for something inside it that is about to be. */
function showFrame(f: HTMLIFrameElement | null, behavior: ScrollBehavior) {
  if (!f) return;
  const box = f.closest("[data-pane-body]")?.getBoundingClientRect();
  const at = f.getBoundingClientRect();
  if (at.top < (box?.top ?? 0) || (box && at.bottom > box.bottom)) f.scrollIntoView({ behavior });
}

export function HtmlFrame({
  title,
  html,
  onToc,
  onFind,
  host,
}: {
  title: string;
  html: string;
  onToc?: (toc: HtmlToc | null) => void;
  /** Takes the page's own search while it is shown; needs a `host`. Keep it stable. */
  onFind?: (find: HtmlFind | null) => void;
  host?: HtmlFrameHost;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [nonce] = useState(frameNonce);
  const src = host?.src(nonce);
  const { doc, entries } = useMemo(
    () => prepareHtml(html, { toc: !!onToc, nonce, opens: host?.opens }),
    [html, onToc, nonce, host],
  );
  const [active, setActive] = useState("");
  const top = useRef(0);
  const ready = useRef(false);
  const find = useRef<ReturnType<typeof frameFind> | null>(null);
  useLayoutEffect(() => {
    if (!host || !onFind) return;
    find.current = frameFind(
      (message) => frame.current?.contentWindow?.postMessage(message, "*"),
      () => showFrame(frame.current, "instant"),
      host.findMarks,
    );
    onFind(find.current.find);
    return () => {
      find.current = null;
      onFind(null);
    };
  }, [host, onFind]);
  // The served frame is sent its document when it asks, and each newer one
  // in place, at the same scroll position.
  const send = useRef(() => {});
  useLayoutEffect(() => {
    send.current = () => {
      find.current?.written();
      if (src && ready.current) frame.current?.contentWindow?.postMessage({ axeFrame: "doc", html: doc, top: top.current }, "*");
    };
    send.current();
  }, [src, doc]);
  // The frame takes its document's height, up to its CSS cap (a longer doc
  // scrolls inside it, as the contents expect). Listening from layout, and
  // asking again on load: WebKit can load a srcdoc frame before effects run.
  useLayoutEffect(() => {
    const listen = (e: MessageEvent) => {
      const f = frame.current;
      const d = e.data as FrameMessage | null;
      if (!f || !d || e.source !== f.contentWindow) return;
      if (d.axeToc === "active" && typeof d.id === "string") setActive(d.id);
      if (d.axeFrame === "height" && typeof d.height === "number" && d.height > 0) {
        // Its border too, or a page that fits would still scroll.
        f.style.height = `${Math.ceil(d.height) + f.offsetHeight - f.clientHeight}px`;
        f.dataset.sized = "";
      }
      if (!host) return;
      find.current?.hear(d);
      const held: Modifiers = { metaKey: !!d.metaKey, ctrlKey: !!d.ctrlKey, shiftKey: !!d.shiftKey, altKey: !!d.altKey };
      if (d.axeFrame === "ready") {
        ready.current = true;
        send.current();
      } else if (d.axeFrame === "scroll" && typeof d.top === "number") {
        top.current = d.top;
      } else if (d.axeFrame === "link" && typeof d.href === "string") {
        host.openLink(d.href, held);
      } else if (d.axeFrame === "menu" && (typeof d.href === "string" || d.media === true)) {
        host.menu?.(typeof d.href === "string" ? d.href : undefined, d.media === true);
      } else if (d.axeFrame === "press") {
        // Events in a frame stop there. As one on the frame, a press focuses
        // the pane and closes an open menu, and a shortcut reaches the app.
        f.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, ...held }));
      } else if (d.axeFrame === "key" && typeof d.key === "string" && document.activeElement === f) {
        // Only while the frame has the keyboard: a page cannot press the app's keys while you type elsewhere.
        f.dispatchEvent(
          new KeyboardEvent("keydown", { key: d.key, code: d.code, repeat: d.repeat, bubbles: true, cancelable: true, ...held }),
        );
      }
    };
    addEventListener("message", listen);
    return () => removeEventListener("message", listen);
  }, [host]);
  useEffect(() => {
    if (!onToc) return;
    onToc(
      entries.length
        ? {
            entries,
            active: entries.some((e) => e.id === active) ? active : "",
            jump: (id) => {
              const f = frame.current;
              if (!f) return;
              showFrame(f, matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth");
              f.contentWindow?.postMessage({ axeToc: "jump", id }, "*");
            },
          }
        : null,
    );
  }, [onToc, entries, active]);
  useEffect(() => () => onToc?.(null), [onToc]);
  return (
    <iframe
      ref={frame}
      className={styles.frame}
      // An app opens the links itself: no popups.
      sandbox={host ? "allow-scripts" : "allow-scripts allow-popups allow-popups-to-escape-sandbox"}
      referrerPolicy="no-referrer"
      {...(src ? { src } : { srcDoc: doc })}
      title={title}
      onLoad={(e) => e.currentTarget.contentWindow?.postMessage({ axeFrame: "measure" }, "*")}
    />
  );
}

export function HtmlDoc({
  path,
  html,
  source,
  onToc,
  onFind,
  host,
}: {
  path: string;
  html: string;
  /** The file as code, for Source. */
  source: ReactNode;
  onToc?: (toc: HtmlToc | null) => void;
  /** As in `HtmlFrame`: null while the source shows. */
  onFind?: (find: HtmlFind | null) => void;
  host?: HtmlFrameHost;
}) {
  const [view, setView] = useState("Rendered");
  return (
    <div className={styles.html}>
      <Tabs
        tabs={["Rendered", "Source"]}
        value={view}
        onChange={setView}
        className={styles.toggle}
        data-command={host && "pane.press"}
      />
      {view === "Rendered" ? (
        <HtmlFrame title={`Rendered ${path}`} html={html} onToc={onToc} onFind={onFind} host={host} />
      ) : (
        source
      )}
    </div>
  );
}
