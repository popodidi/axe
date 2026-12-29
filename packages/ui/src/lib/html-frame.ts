// Stored HTML in a sandboxed frame, for the portal and Axe Desktop
// (components/html-doc.tsx): the cleaning, the frame's own scripts and its
// CSP. No React here: Desktop's Main serves `frameShell` from it.
//
// The frame has an opaque origin (sandbox without allow-same-origin), so
// nothing in it can reach the app's cookies and storage. The markup is also
// cleaned first: scripts, base and refresh tags go, relative links and images
// (which have nothing to resolve against) become inert. A CSP forbids every
// script but the frame's own, pinned by a nonce. The doc's own scripts and
// handlers are removed before it renders.
import { markHtmlHeadings, tocEntries, type TocEntry } from "./doc-toc";

// The frame's scroll spy: posts the heading in view (the last past a line
// 20% down, the last at the end) to the page, and scrolls to a heading the
// page asks for (smoothly, unless the reader prefers reduced motion). It
// reads only the marked headings and knows nothing else.
const FRAME_SPY = `(() => {
  const hs = Array.from(document.querySelectorAll("[data-axe-toc]"));
  let last = null, frame = 0;
  const spy = () => {
    frame = 0;
    if (hs[0] && !hs[0].isConnected) return;
    const root = document.scrollingElement, line = innerHeight * 0.2;
    let i = 0;
    hs.forEach((h, j) => { if (h.getBoundingClientRect().top <= line) i = j; });
    if (root.scrollTop > 0 && root.scrollTop + innerHeight >= root.scrollHeight - 2) i = hs.length - 1;
    const id = hs[i] ? hs[i].id : "";
    if (id !== last) { last = id; parent.postMessage({ axeToc: "active", id }, "*"); }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(spy); };
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule);
  addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== parent || !d || d.axeToc !== "jump") return;
    const el = hs.find((h) => h.id === d.id);
    if (el) {
      el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
      schedule();
    }
  });
  spy();
})();`;

// The frame's height report: its document's height (the root's box, not
// the frame's viewport) on load, whenever it changes, and when the page
// asks. The frame then fits a short doc with no dead space (task 3500).
const FRAME_SIZE = `(() => {
  const root = document.documentElement;
  const post = () =>
    parent.postMessage({ axeFrame: "height", height: Math.ceil(root.getBoundingClientRect().height) }, "*");
  new ResizeObserver(post).observe(root);
  addEventListener("load", post);
  addEventListener("message", (e) => {
    if (e.source === parent && e.data && e.data.axeFrame === "measure") post();
  });
  post();
})();`;

// Writes the document the page sends in place of the one shown, at the
// scroll position it names. document.open drops the old document's
// listeners, so each written document brings this again (FRAME_HOST).
const FRAME_WRITE = `addEventListener("message", (e) => {
  const d = e.data;
  if (e.source !== parent || !d || d.axeFrame !== "doc") return;
  document.open();
  document.write(d.html);
  document.close();
  scrollTo({ top: d.top, behavior: "instant" });
});`;

// For an app that opens the links itself (HtmlFrameHost): a click on a link,
// app shortcuts, a press (to focus the pane) and the scroll position go to
// the page. The frame itself opens nothing.
const FRAME_HOST = `(() => {
  const tell = (axeFrame, e, more) => parent.postMessage({
    axeFrame, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, ...more,
  }, "*");
  const follow = (e) => {
    const a = e.target instanceof Element && e.target.closest("a, area");
    const href = a && (a.getAttribute("href") || a.getAttribute("xlink:href"));
    if (!href || href.startsWith("#")) return false;
    e.preventDefault();
    if (!e.button && !e.repeat) tell("link", e, { href });
    return true;
  };
  addEventListener("click", follow, true);
  addEventListener("auxclick", follow, true);
  addEventListener("contextmenu", (e) => {
    const at = e.target instanceof Element && e.target;
    const a = at && at.closest("a, area");
    const link = a && (a.getAttribute("href") || a.getAttribute("xlink:href"));
    const href = link && !link.startsWith("#") ? link : undefined;
    const media = !!at && at.matches("img, image, video, audio");
    if (!href && !media) return;
    // The app learns which picture it was from the browser's own event.
    if (!media) e.preventDefault();
    tell("menu", e, { href, media });
  }, true);
  addEventListener("pointerdown", (e) => tell("press", e), true);
  addEventListener("scroll", (e) => tell("scroll", e, { top: scrollY }), { passive: true });
  addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === "Enter" && follow(e)) return;
    if (!mod && e.key !== "Escape") return;
    if (/^[k.]$/i.test(e.key)) e.preventDefault();
    tell("key", e, { key: e.key, code: e.code, repeat: e.repeat });
  }, true);
})();
${FRAME_WRITE}`;

/** The frame's CSP: styles, pictures, fonts and media, and only the scripts with `nonce`. */
export const frameCsp = (nonce: string) =>
  `default-src 'none'; img-src data: http: https:; style-src 'unsafe-inline' data: http: https:; font-src data: http: https:; media-src data: http: https:; form-action 'none'; script-src 'nonce-${nonce}'`;

/** The empty page an app serves with `frameCsp(nonce)`: it asks for its document and shows it. */
export const frameShell = (nonce: string) =>
  `<!doctype html><script nonce="${nonce}">${FRAME_WRITE}\nparent.postMessage({ axeFrame: "ready" }, "*");</script>`;

export const frameNonce = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

// Absolute (or in-page) URLs keep working; anything else would resolve
// against the app and is dropped.
const resolvable = (url: string) => /^(https?:|data:|mailto:|#)/i.test(url.trim());

/**
 * The cleaned document and, when `toc` is asked for and the doc is long
 * enough, its contents with the scroll spy added. `opens` is an app that
 * opens links itself and says which it can; without it a link that resolves
 * opens in a new tab.
 */
export function prepareHtml(
  html: string,
  { toc = false, nonce = frameNonce(), opens }: { toc?: boolean; nonce?: string; opens?: (href: string) => boolean } = {},
): { doc: string; entries: TocEntry[] } {
  const d = new DOMParser().parseFromString(html, "text/html");
  d.querySelectorAll("script, noscript, base, object, embed, iframe, frame, frameset").forEach(
    (e) => e.remove(),
  );
  d.querySelectorAll("meta[http-equiv]").forEach((e) => e.remove());
  d.querySelectorAll("*").forEach((el) => {
    for (const a of Array.from(el.attributes)) {
      if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
    }
  });
  // An image with nothing to load from keeps its place as its alt text.
  d.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    if (resolvable(src)) return;
    const span = d.createElement("span");
    span.setAttribute("data-unresolved", src);
    span.title = `${src} (not available here)`;
    span.textContent = `[${img.getAttribute("alt") || src || "image"}]`;
    img.replaceWith(span);
  });
  d.querySelectorAll("[src], [poster]").forEach((el) => {
    for (const a of ["src", "poster"]) {
      const v = el.getAttribute(a);
      if (v !== null && !resolvable(v)) el.removeAttribute(a);
    }
  });
  d.querySelectorAll("[srcset]").forEach((el) => el.removeAttribute("srcset"));
  d.querySelectorAll("a[href], area[href], link[href]").forEach((el) => {
    const href = el.getAttribute("href")!.trim();
    const link = el.localName !== "link";
    if (link && opens && !href.startsWith("#") ? !opens(href) : !resolvable(href)) {
      el.removeAttribute("href");
      el.setAttribute("title", `${href} (not available here)`);
    } else if (href.startsWith("#")) el.setAttribute("target", "_self");
  });
  const entries = toc ? tocEntries(markHtmlHeadings(d)) : [];
  const meta = d.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = frameCsp(nonce);
  const target = d.createElement("base");
  target.target = "_blank";
  d.head.prepend(meta, target);
  const script = d.createElement("script");
  script.setAttribute("nonce", nonce);
  script.textContent = [FRAME_SIZE, ...(entries.length ? [FRAME_SPY] : []), ...(opens ? [FRAME_HOST] : [])].join("\n");
  d.body.append(script);
  return { doc: "<!doctype html>" + d.documentElement.outerHTML, entries };
}
