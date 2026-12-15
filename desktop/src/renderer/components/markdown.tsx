/**
 * Message text as safe Markdown (GFM): headings, emphasis, lists, quotes,
 * tables, inline code and fenced code with a stable-width Copy. Raw HTML is
 * never rendered (`skipHtml`), images in text are shown as links, and every
 * link opens through Main's allow-list, never in the app.
 */
import { useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useAxe } from "../api";
import styles from "./markdown.module.css";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node)
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(textOf(children).replace(/\n$/, ""));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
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

export function Markdown({ text }: { text: string }) {
  const api = useAxe();
  const components: Components = {
    a: ({ href, children }) => (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (href) void api.openExternal(href);
        }}
      >
        {children}
      </a>
    ),
    img: ({ alt, src }) => (
      <a
        href={typeof src === "string" ? src : undefined}
        onClick={(e) => {
          e.preventDefault();
          if (typeof src === "string") void api.openExternal(src);
        }}
      >
        {alt || "image"}
      </a>
    ),
    pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  };
  return (
    <div className={styles.prose}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
