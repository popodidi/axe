import type { ComponentProps } from "react";
import { Search } from "../ui";
import { useSearchDraft } from "../../lib/use-search-draft";

/**
 * A list view's search box bound to the URL's `q`: the text follows the keys
 * at once and reaches the URL (and the filtering and server search behind
 * it) once typing pauses, on Enter or on blur (lib/use-search-draft.ts).
 */
export function SearchBox({
  value,
  onCommit,
  onKeyDown,
  onBlur,
  ...props
}: Omit<ComponentProps<typeof Search>, "value" | "onChange"> & {
  value: string;
  onCommit: (value: string) => void;
}) {
  const { draft, change, flush } = useSearchDraft(value, onCommit);
  return (
    <Search
      {...props}
      value={draft}
      onChange={(e) => change(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") flush();
        onKeyDown?.(e);
      }}
      onBlur={(e) => {
        flush();
        onBlur?.(e);
      }}
    />
  );
}
