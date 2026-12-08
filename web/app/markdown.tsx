import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import type { Element, ElementContent } from "hast";
import { CodeBlock, MermaidDiagram, Prose, Table } from "../components/ui";
import { rehypeHeadingIds } from "../lib/doc-toc";
// The source of a ```mermaid fence (`<pre><code class="language-mermaid">`,
// after sanitizing), or undefined for any other block.
function mermaidSource(pre: Element | undefined): string | undefined {
  const code = pre?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return undefined;
  const cls = code.properties.className;
  if (!(Array.isArray(cls) && cls.includes("language-mermaid"))) return undefined;
  const text = (n: ElementContent): string =>
    n.type === "text" ? n.value : n.type === "element" ? n.children.map(text).join("") : "";
  return text(code).replace(/\n$/, "");
}
export default function Markdown({
  body,
  compact = false,
  headingIds,
  document = false,
}: {
  body: string;
  compact?: boolean;
  // Give h1-h3 anchor ids with this prefix (the doc page's contents).
  headingIds?: string;
  // Set as a document on its own page (the doc page).
  document?: boolean;
}) {
  return (
    <Prose compact={compact} document={document}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[
          rehypeSanitize,
          rehypeHighlight,
          ...(headingIds === undefined
            ? []
            : [[rehypeHeadingIds, { prefix: headingIds }] as [typeof rehypeHeadingIds, object]]),
        ]}
        components={{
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
            const mermaid = mermaidSource(node);
            return mermaid === undefined ? (
              <CodeBlock {...props} />
            ) : (
              <MermaidDiagram source={mermaid} />
            );
          },
        }}
      >
        {body}
      </ReactMarkdown>
    </Prose>
  );
}
