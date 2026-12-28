// The portal's Markdown: the shared renderer (@axe-os/ui `Markdown`: GFM,
// sanitize, callouts, math, Mermaid, highlighting) with the portal's own
// `blob:<sha256>` embeds, read from the doc's server (lib/blob-embed.ts).
import { createContext, useContext, isValidElement, type ReactNode, type ComponentProps } from "react";
import { CodeBlock, CopyButton, Markdown as SharedMarkdown } from "@axe-os/ui";
import { useCopy } from "../components/dashboard/copy-actions";
import styles from "./markdown.module.css";
import { BlobEmbed } from "../components/ui";
import { blobEmbedSha } from "../lib/blob-embed";

// The server that `blob:<sha256>` embeds read from, for `Image` below.
const BlobBase = createContext<string | undefined>(undefined);

function Image({ node, ...props }: ComponentProps<"img"> & { node?: unknown }) {
  const base = useContext(BlobBase);
  const sha = blobEmbedSha(typeof props.src === "string" ? props.src : undefined);
  if (sha) return <BlobEmbed base={base} sha={sha} alt={props.alt || ""} />;
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  return <img {...props} />;
}

// Highlighting splits the source across nested spans. Drop only the
// renderer's final newline, retaining any blank lines in the fence.
function codeText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(codeText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? codeText(node.props.children) : "";
}

function DocCodeBlock(props: ComponentProps<"pre">) {
  const copy = useCopy();
  return (
    <div className={styles.block}>
      <CodeBlock {...props} />
      <CopyButton text={codeText(props.children).replace(/\n$/, "")} label="Copy code" generatedLabels onCopy={copy} />
    </div>
  );
}

// At module level: a function made on each render would be a new element
// type, so every redraw of the page would mount the embeds again, download
// each image and reset each video.
const components = { img: Image };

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
    <BlobBase value={blobBase}>
      <SharedMarkdown
        body={body}
        compact={compact}
        document={document}
        codeBlock={document ? DocCodeBlock : undefined}
        headingIds={headingIds}
        components={components}
      />
    </BlobBase>
  );
}
