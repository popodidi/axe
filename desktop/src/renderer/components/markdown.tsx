/**
 * Message text through the shared Markdown renderer (@axe-os/ui `Markdown`,
 * the portal's: GFM, callouts, math, Mermaid, highlighting, sanitized), with
 * the chat's own behaviour: fenced code gets a stable-width Copy (through
 * Main). A single newline is a line break, as in any chat (bullets typed one
 * per line stay on their lines). Raw HTML is never rendered (`skipHtml`),
 * images in text are shown as links, and every link opens through Main's
 * allow-list, never in the app. A `kind:id` word that names one of the
 * message's stored refs (`refs`) renders as an inline ref chip
 * (`renderRef`); inside a link or code it stays text.
 */
import { createContext, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { defaultUrlTransform, type Components } from "react-markdown";
import { CodeBlock as SharedCodeBlock, Markdown as SharedMarkdown, type MarkdownAllow } from "@axe-os/ui";
import { REF_KINDS, refWords } from "@axe-os/client-core";
import { useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import { isSafeAxeRefUrl } from "../canvas/markdown-media";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { itemMenu } from "../link-menu";
import { linkOptions } from "../link-router";
import styles from "./markdown.module.css";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node)
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

function CodeBlock({ children, ...props }: ComponentProps<"pre">) {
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
    <div ref={itemMenu({ code: copy })} className={styles.code}>
      <button data-command="clipboard.copy" data-control="code-copy" data-find-skip="" type="button" className={styles.copy} onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </button>
      <SharedCodeBlock {...props}>{children}</SharedCodeBlock>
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

// Beyond the shared sanitizer's default: links to typed refs, and the ref
// word marks remarkRefs leaves for `renderRef`.
const CHAT_ALLOW: MarkdownAllow = { hrefProtocols: REF_KINDS, attributes: { span: ["dataAxeRef"] } };

type Activate = (href: string | undefined, download: boolean, modifiers: LinkModifiers) => void;
type Handlers = { activate: Activate; renderRef?: (ref: string) => ReactNode };

// The current render's callbacks, read by the module-level components below:
// a cached message tree (`cacheKey`) never holds a stale closure.
const HandlersContext = createContext<Handlers | null>(null);

const components: Omit<Components, "pre" | "code" | "blockquote"> = {
  a: function MarkdownLink({ href, download, children, ...rest }) {
    const h = useContext(HandlersContext);
    return (
      <a data-command="link.open"
        data-control="link"
        data-link={(rest as { "data-link"?: string })["data-link"]}
        href={href}
        onClick={(e) => {
          e.preventDefault();
          h?.activate(href, Boolean(download), e);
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
      <a data-command="link.open"
        href={url}
        onClick={(e) => {
          e.preventDefault();
          h?.activate(url, false, e);
        }}
      >
        {alt || "image"}
      </a>
    );
  },
  span: function MarkdownSpan({ node, children, ...rest }) {
    const h = useContext(HandlersContext);
    const ref = node?.properties?.dataAxeRef;
    if (typeof ref === "string" && h?.renderRef) return <>{h.renderRef(ref)}</>;
    return <span {...rest}>{children}</span>;
  },
};

const urlTransform = (url: string) => (isSafeAxeRefUrl(url) ? url.trim() : defaultUrlTransform(url));
const PLAIN_PLUGINS = [remarkBreaks];

export function Markdown({
  text,
  refs,
  renderRef,
}: {
  text: string;
  refs?: ReadonlySet<string>;
  renderRef?: (ref: string) => ReactNode;
}) {
  const api = useAxe();
  const links = useLinkDispatch();
  const activate: Activate = (href, download, modifiers) => {
    if (!href) return;
    if (links) {
      void links.openLink(href, { download, ...linkOptions(modifiers) });
    } else {
      void api.openExternal(href);
    }
  };
  const known = refs?.size && renderRef ? refs : undefined;
  // Switching chats remounts every message: the key (ref set + text) lets it
  // reuse the parsed tree instead of parsing them all in one long frame.
  const cacheKey = known ? `${[...known].sort().join(" ")}\u0000${text}` : `\u0000${text}`;
  return (
    <HandlersContext.Provider value={{ activate, renderRef }}>
      <SharedMarkdown
        body={text}
        compact
        className={styles.prose}
        remarkPlugins={known ? [remarkBreaks, remarkRefs(known)] : PLAIN_PLUGINS}
        skipHtml
        urlTransform={urlTransform}
        allow={CHAT_ALLOW}
        components={components}
        codeBlock={CodeBlock}
        cacheKey={cacheKey}
      />
    </HandlersContext.Provider>
  );
}
