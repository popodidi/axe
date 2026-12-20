// The portal's Markdown: the shared renderer (@axe-os/ui `Markdown`: GFM,
// sanitize, callouts, math, Mermaid, highlighting) with the portal's own
// `blob:<sha256>` embeds, read from the doc's server (lib/blob-embed.ts).
import { Markdown as SharedMarkdown } from "@axe-os/ui";
import { BlobEmbed } from "../components/ui";
import { blobEmbedSha } from "../lib/blob-embed";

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
    <SharedMarkdown
      body={body}
      compact={compact}
      document={document}
      headingIds={headingIds}
      components={{
        img: ({ node, ...props }) => {
          const sha = blobEmbedSha(typeof props.src === "string" ? props.src : undefined);
          if (sha) return <BlobEmbed base={blobBase} sha={sha} alt={props.alt || ""} />;
          // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
          return <img {...props} />;
        },
      }}
    />
  );
}
