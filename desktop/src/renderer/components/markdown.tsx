/**
 * Message text as safe Markdown (GFM): headings, emphasis, lists, quotes,
 * tables, inline code and fenced code with a stable-width Copy. A single
 * newline is a line break, as in any chat (bullets typed one per line stay
 * on their lines). Raw HTML is
 * never rendered (`skipHtml`), images in text are shown as links, and every
 * link opens through Main's allow-list, never in the app. A `kind:id` word
 * that names one of the message's stored refs (`refs`) renders as an inline
 * ref chip (`renderRef`); inside a link or code it stays text.
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { refWords } from "../../shared/refs";
import { useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import { isSafeAxeRefUrl } from "../canvas/markdown-media";
import { chatClickModeFromModifiers, type ChatClickMode } from "../link-router";
import styles from "./markdown.module.css";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node)
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const api = useAxe();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // Through Main: Main's permission handler refuses `navigator.clipboard`.
  const copy = async () => {
    const r = await api.copyText(textOf(children).replace(/\n$/, "")).catch(() => null);
    clearTimeout(timer.current);
    setCopied(!!r?.ok);
    if (r?.ok) timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className={styles.code}>
      <button type="button" className={styles.copy} onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </button>
      <pre>{children}</pre>
    </div>
  );
}

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };

/** A remark plugin: each newline inside a paragraph's text becomes a hard
 * break (what remark-breaks does); code keeps its own newlines. */
function remarkBreaks() {
  const walk = (node: MdNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap((c): MdNode[] => {
      if (c.type !== "text" || !c.value?.includes("\n")) {
        walk(c);
        return [c];
      }
      return c.value.split(/[ \t]*\r?\n/).flatMap((part, i): MdNode[] => [...(i ? [{ type: "break" }] : []), ...(part ? [{ type: "text", value: part }] : [])]);
    });
  };
  return (tree: MdNode) => walk(tree);
}

/** A remark plugin: text `kind:id` words naming a ref in `known` become
 * `<span data-axe-ref>` nodes; link text and code are left alone. */
function remarkRefs(known: ReadonlySet<string>) {
  const walk = (node: MdNode) => {
    if (!node.children || node.type === "link" || node.type === "linkReference") return;
    node.children = node.children.flatMap((c): MdNode[] => {
      if (c.type !== "text" || !c.value) {
        walk(c);
        return [c];
      }
      const hits = refWords(c.value, known);
      if (!hits.length) return [c];
      const out: MdNode[] = [];
      let at = 0;
      for (const h of hits) {
        if (h.start > at) out.push({ type: "text", value: c.value.slice(at, h.start) });
        out.push({ type: "text", value: c.value.slice(h.start, h.end), data: { hName: "span", hProperties: { dataAxeRef: h.ref } } });
        at = h.end;
      }
      if (at < c.value.length) out.push({ type: "text", value: c.value.slice(at) });
      return out;
    });
  };
  return () => (tree: MdNode) => walk(tree);
}

type Activate = (href: string | undefined, download: boolean, mode: ChatClickMode) => void;
type Handlers = { activate: Activate; renderRef?: (ref: string) => ReactNode };

/** The per-render callbacks, read by the stable `components` below so a cached
 * element tree never holds a stale closure. */
const HandlersContext = createContext<Handlers | null>(null);

const components: Components = {
  a: function MarkdownLink({ href, download, children }) {
    const h = useContext(HandlersContext);
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          h?.activate(href, Boolean(download), chatClickModeFromModifiers(e));
        }}
      >
        {children}
      </a>
    );
  },
  img: function MarkdownImage({ alt, src }) {
    const h = useContext(HandlersContext);
    const url = typeof src === "string" ? src : undefined;
    return (
      <a
        href={url}
        onClick={(e) => {
          e.preventDefault();
          h?.activate(url, false, chatClickModeFromModifiers(e));
        }}
      >
        {alt || "image"}
      </a>
    );
  },
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  span: function MarkdownSpan({ node, children, ...rest }) {
    const h = useContext(HandlersContext);
    const ref = node?.properties?.dataAxeRef;
    if (typeof ref === "string" && h?.renderRef) return <>{h.renderRef(ref)}</>;
    return <span {...rest}>{children}</span>;
  },
};

const urlTransform = (url: string) => (isSafeAxeRefUrl(url) ? url.trim() : defaultUrlTransform(url));

/** Parsed message trees by text (and ref set), so remounting a chat (switching
 * back to it, a thread pane) reuses them instead of re-parsing every message
 * in one long frame. The output is a pure function of the key: callbacks come
 * from `HandlersContext`. Bounded LRU. */
const PARSED_MAX = 1000;
const parsed = new Map<string, ReactNode>();

function parse(text: string, refs: ReadonlySet<string> | undefined): ReactNode {
  const key = refs ? `${[...refs].sort().join(" ")}\u0000${text}` : text;
  const hit = parsed.get(key);
  if (hit !== undefined) {
    parsed.delete(key);
    parsed.set(key, hit);
    return hit;
  }
  const out = ReactMarkdown({
    children: text,
    remarkPlugins: refs ? [remarkGfm, remarkBreaks, remarkRefs(refs)] : [remarkGfm, remarkBreaks],
    skipHtml: true,
    urlTransform,
    components,
  });
  parsed.set(key, out);
  if (parsed.size > PARSED_MAX) parsed.delete(parsed.keys().next().value as string);
  return out;
}

export function Markdown({
  text,
  refs,
  renderRef,
  onChat,
}: {
  text: string;
  refs?: ReadonlySet<string>;
  renderRef?: (ref: string) => ReactNode;
  onChat?: (id: number) => void;
}) {
  const api = useAxe();
  const links = useLinkDispatch();
  const activate: Activate = (href, download, mode) => {
    if (!href) return;
    if (links) {
      void links.openLink(href, {
        download,
        ...(mode === "preview" ? { preview: true, onChat } : mode === "new_tab" ? { newTab: true } : {}),
      });
    } else {
      void api.openExternal(href);
    }
  };
  const tree = parse(text, refs?.size && renderRef ? refs : undefined);
  return (
    <div className={styles.prose}>
      <HandlersContext.Provider value={{ activate, renderRef }}>{tree}</HandlersContext.Provider>
    </div>
  );
}
