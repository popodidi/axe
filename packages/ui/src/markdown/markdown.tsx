"use client";
// The one Markdown renderer of the axe UIs (the portal and Axe Desktop): GFM,
// sanitized (no raw HTML), callouts (`> [!NOTE]`), math (`$...$`, `$$...$$`,
// ```math, KaTeX), ```mermaid diagrams and code highlighting. KaTeX and
// Mermaid load only when a formula or diagram mounts. An app brings only its
// own behaviour: links, images, ref chips, a code block with Copy, extra
// remark plugins, through props.
import { createContext, createElement, useContext, type ComponentProps, type ComponentType, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema, type Options as Schema } from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import type { Element, ElementContent, Root, RootContent } from "hast";
import type { PluggableList } from "unified";
import { Table } from "../components/table";
import { rehypeHeadingIds } from "../lib/doc-toc";
import { Callout } from "./callout";
import type { CalloutType } from "@axe-os/client-core";
import { rehypeCallouts } from "./callouts";
import { CodeBlock } from "./code-block";
import { MathFormula } from "./math-formula";
import { remarkMathSafe } from "./math";
import { MermaidDiagram } from "./mermaid-diagram";
import { Prose } from "./prose";

// rehype-highlight registers every common grammar each time a processor
// attaches it, and react-markdown builds its processor on every render:
// about 0.6 ms per message, most of a chat message's render. One
// transformer, made once, serves every render.
const highlight = rehypeHighlight();
const rehypeHighlightOnce = () => highlight;

// A store blob embed by sha: `![alt](blob:<sha256>)`.
const BLOB_EMBED = /^blob:[0-9a-f]{64}$/i;

// Keep a well-formed `blob:<sha256>` image source; every other URL goes
// through react-markdown's safe-protocol filter.
export const markdownUrlTransform: UrlTransform = (url, key) =>
  key === "src" && BLOB_EMBED.test(url.trim()) ? url.trim() : defaultUrlTransform(url);

export type MarkdownAllow = {
  // More URL schemes a link may use (Desktop's typed refs: `task:42`).
  hrefProtocols?: readonly string[];
  // More properties (hast names) an element may keep (`span: ["dataAxeRef"]`).
  attributes?: Readonly<Record<string, readonly string[]>>;
};

// The address of a link as its author wrote it, where the page would hold it
// re-encoded (other scripts, a stray `%`): `data-link`, for a Copy link.
type LinkNode = { type: string; url?: string; identifier?: string; children?: LinkNode[]; data?: { hProperties?: Record<string, unknown> } };
const REENCODED = /[^\w\-.~:/?#@!$&'()*+,;=%]|%(?![0-9a-z]{2})/i;
const keepAddresses = (tree: LinkNode) => {
  const defined = new Map<string, string>();
  const walk = (node: LinkNode, visit: (n: LinkNode) => void) => {
    visit(node);
    node.children?.forEach((c) => walk(c, visit));
  };
  walk(tree, (n) => {
    if (n.type === "definition" && n.identifier && n.url && !defined.has(n.identifier)) defined.set(n.identifier, n.url);
  });
  walk(tree, (n) => {
    const url = n.type === "link" ? n.url : n.type === "linkReference" ? defined.get(n.identifier ?? "") : undefined;
    if (url && REENCODED.test(url)) n.data = { ...n.data, hProperties: { ...n.data?.hProperties, dataLink: url } };
  });
};
const remarkKeepAddresses = () => keepAddresses as never;

// The default schema plus `blob:` image sources and an app's `allow`.
function sanitizeSchema(allow: MarkdownAllow | undefined): Schema {
  const protocols = defaultSchema.protocols ?? {};
  const attributes: NonNullable<Schema["attributes"]> = { ...defaultSchema.attributes, a: [...(defaultSchema.attributes?.a ?? []), "dataLink"] };
  for (const [tag, names] of Object.entries(allow?.attributes ?? {})) {
    attributes[tag] = [...(attributes[tag] ?? []), ...names];
  }
  return {
    ...defaultSchema,
    attributes,
    protocols: {
      ...protocols,
      href: [...(protocols.href ?? []), ...(allow?.hrefProtocols ?? [])],
      src: [...(protocols.src ?? []), "blob"],
    },
  };
}
const DEFAULT_SCHEMA = sanitizeSchema(undefined);

// URL schemes are case-insensitive (RFC 3986 3.1) but the sanitizer's
// protocol check is not: lowercase the scheme of every protocol-checked
// URL first, so `HTTPS://x` and `BLOB:<sha>` pass and `JAVASCRIPT:` is
// still dropped.
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const PROTOCOL_KEYS = Object.keys(defaultSchema.protocols ?? {});
const lowerSchemes = (node: Root | RootContent) => {
  if (node.type !== "root" && node.type !== "element") return;
  if (node.type === "element") {
    for (const key of PROTOCOL_KEYS) {
      const url = node.properties[key];
      if (typeof url === "string") {
        node.properties[key] = url.replace(SCHEME, (scheme) => scheme.toLowerCase());
      }
    }
  }
  node.children.forEach(lowerSchemes);
};
const rehypeLowerSchemes = () => lowerSchemes;

const text = (n: ElementContent): string =>
  n.type === "text" ? n.value : n.type === "element" ? n.children.map(text).join("") : "";
const isLanguage = (code: Element | undefined, lang: string) => {
  const cls = code?.properties.className;
  return Array.isArray(cls) && cls.includes(`language-${lang}`);
};
// The source of a ```<lang> fence (`<pre><code class="language-<lang>">`,
// after sanitizing), or undefined for any other block. Display math
// (`$$` on its own lines) is a ```math fence by now.
function fenceSource(pre: Element | undefined, lang: string): string | undefined {
  const code = pre?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return undefined;
  if (!isLanguage(code, lang)) return undefined;
  return text(code).replace(/\n$/, "");
}

// The app's plain code block, for the shared `pre` below.
const CodeBlockContext = createContext<ComponentType<ComponentProps<"pre">>>(CodeBlock);

// Element components live at module level: an element type that is a new
// function on each render would remount its subtree every render (a live
// pane's tick would redraw each diagram and formula from scratch).
const DEFAULTS: Components = {
  // In-page anchors stay in the page; other links open a new tab.
  a: ({ children, node, ...props }) =>
    props.href?.startsWith("#") ? (
      <a {...props}>{children}</a>
    ) : (
      <a {...props} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ),
  table: ({ node, ...props }) => <Table {...props} />,
};

function SharedPre({ node, ...props }: ComponentProps<"pre"> & ExtraProps) {
  const codeBlock = useContext(CodeBlockContext);
  const mermaid = fenceSource(node, "mermaid");
  if (mermaid !== undefined) return <MermaidDiagram source={mermaid} />;
  const math = fenceSource(node, "math");
  if (math !== undefined) return <MathFormula source={math} display />;
  return createElement(codeBlock, props);
}

// Code, fences and quotes are always the shared ones.
const SHARED: Components = {
  pre: SharedPre,
  // Inline math (`$...$`, `$$...$$`); a code block's <code> is drawn by `pre`.
  code: ({ node, ...props }) =>
    node && isLanguage(node, "math") ? (
      <MathFormula source={text(node)} display={false} />
    ) : (
      <code {...props} />
    ),
  blockquote: ({ node, ...props }) => {
    const type = node?.properties.dataCallout;
    return typeof type === "string" ? (
      <Callout type={type as CalloutType}>{props.children}</Callout>
    ) : (
      <blockquote {...props} />
    );
  },
};

export type MarkdownProps = {
  body: string;
  // Tighter type and spacing (side panes, chat messages).
  compact?: boolean;
  // Set as a document on its own page (a doc view).
  document?: boolean;
  // Give h1-h3 anchor ids with this prefix (a doc's contents).
  headingIds?: string;
  // An app's own class on the prose root, after the shared one.
  className?: string;
  // An app's remark plugins, after GFM and math (line breaks, ref words).
  remarkPlugins?: PluggableList;
  urlTransform?: UrlTransform;
  // An app's elements: links, images, ref spans, headings. Code, fences
  // and quotes stay the shared ones (see `codeBlock`).
  components?: Omit<Components, "pre" | "code" | "blockquote">;
  // A plain code block (`<pre>`), for an app's own Copy; not a mermaid or
  // math fence.
  codeBlock?: ComponentType<ComponentProps<"pre">>;
  // Drop raw HTML instead of showing it as text.
  skipHtml?: boolean;
  allow?: MarkdownAllow;
  // Reuse the rendered tree for the same key (with the same flags) instead
  // of parsing again, e.g. when a chat remounts its messages. The caller
  // guarantees the output is a pure function of the key: module-level
  // `components` that read callbacks from context, plugins and `allow` fixed
  // per key.
  cacheKey?: string;
};

// Rendered trees by `cacheKey`: a bounded LRU.
const RENDERED_MAX = 1000;
const rendered = new Map<string, ReactNode>();

function cachedRender(key: string, render: () => ReactNode): ReactNode {
  const hit = rendered.get(key);
  if (hit !== undefined) {
    rendered.delete(key);
    rendered.set(key, hit);
    return hit;
  }
  const out = render();
  rendered.set(key, out);
  if (rendered.size > RENDERED_MAX) rendered.delete(rendered.keys().next().value as string);
  return out;
}

export function Markdown({
  body,
  compact = false,
  document = false,
  headingIds,
  className,
  remarkPlugins = [],
  urlTransform = markdownUrlTransform,
  components = {},
  codeBlock: Pre = CodeBlock,
  skipHtml = false,
  allow,
  cacheKey,
}: MarkdownProps) {
  const options: Options = {
    remarkPlugins: [remarkGfm, remarkMathSafe, remarkKeepAddresses, ...remarkPlugins],
    rehypePlugins: [
      // Sanitize first (after lowering URL schemes): callouts and math
      // work on the sanitized tree.
      rehypeLowerSchemes,
      [rehypeSanitize, allow ? sanitizeSchema(allow) : DEFAULT_SCHEMA],
      rehypeCallouts,
      rehypeHighlightOnce,
      ...(headingIds === undefined
        ? []
        : [[rehypeHeadingIds, { prefix: headingIds }] as [typeof rehypeHeadingIds, object]]),
    ],
    skipHtml,
    urlTransform,
    components: { ...DEFAULTS, ...components, ...SHARED },
    children: body,
  };
  return (
    <CodeBlockContext.Provider value={Pre}>
      <Prose compact={compact} document={document} className={className}>
        {cacheKey === undefined ? (
          <ReactMarkdown {...options} />
        ) : (
          // Called, not mounted: the synchronous ReactMarkdown has no hooks.
          cachedRender(`${skipHtml ? 1 : 0}${headingIds ?? ""}\u0000${cacheKey}`, () => ReactMarkdown(options))
        )}
      </Prose>
    </CodeBlockContext.Provider>
  );
}
