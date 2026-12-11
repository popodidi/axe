import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import type { Element, ElementContent } from "hast";
import { BlobEmbed, Callout, CodeBlock, MathFormula, MermaidDiagram, Prose, Table } from "../components/ui";
import { rehypeHeadingIds } from "../lib/doc-toc";
import { rehypeCallouts, type CalloutType } from "../lib/markdown-callouts";
import { remarkMathSafe } from "../lib/markdown-math";
import { blobEmbedSha } from "../lib/blob-embed";
// The default schema, plus `blob:` image sources: an embed by sha
// (`![alt](blob:<sha256>)`, lib/blob-embed.ts). `img` below draws it from
// this server's blob API; doc text never sets the element or its source.
const schema = {
  ...defaultSchema,
  protocols: { ...defaultSchema.protocols, src: [...(defaultSchema.protocols?.src ?? []), "blob"] },
};
// Keep only a well-formed `blob:<sha256>` image source; every other URL
// goes through react-markdown's safe-protocol filter.
const urlTransform = (url: string, key: string) =>
  key === "src" && blobEmbedSha(url) ? url : defaultUrlTransform(url);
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
export default function Markdown({
  body,
  compact = false,
  headingIds,
  document = false,
  blobBase,
}: {
  body: string;
  compact?: boolean;
  // Give h1-h3 anchor ids with this prefix (the doc page's contents).
  headingIds?: string;
  // Set as a document on its own page (the doc page).
  document?: boolean;
  // The server that `blob:<sha256>` embeds read from (the doc's own); with
  // none, an embed shows as a placeholder.
  blobBase?: string;
}) {
  return (
    <Prose compact={compact} document={document}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMathSafe]}
        rehypePlugins={[
          // Sanitize first: callouts and math work on the sanitized tree.
          [rehypeSanitize, schema],
          rehypeCallouts,
          rehypeHighlight,
          ...(headingIds === undefined
            ? []
            : [[rehypeHeadingIds, { prefix: headingIds }] as [typeof rehypeHeadingIds, object]]),
        ]}
        urlTransform={urlTransform}
        components={{
          img: ({ node, ...props }) => {
            const sha = blobEmbedSha(typeof props.src === "string" ? props.src : undefined);
            if (sha) return <BlobEmbed base={blobBase} sha={sha} alt={props.alt || ""} />;
            // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
            return <img {...props} />;
          },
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
          pre: ({ node, ...props }) => {
            const mermaid = fenceSource(node, "mermaid");
            if (mermaid !== undefined) return <MermaidDiagram source={mermaid} />;
            const math = fenceSource(node, "math");
            if (math !== undefined) return <MathFormula source={math} display />;
            return <CodeBlock {...props} />;
          },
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
        }}
      >
        {body}
      </ReactMarkdown>
    </Prose>
  );
}
