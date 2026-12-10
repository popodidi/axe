/**
 * Chart series colors. Groups take the eight categorical hues
 * (accent-tokens.css `--series-0..7`) in order, so every group in one chart
 * has its own hue as long as at most SERIES_HUES groups are hued; callers fold
 * the rest into "Other" (collapseGroups). A "No owner"/"none"/"unknown" bucket
 * and an "Other" fold take neutral greys and never use up a hue.
 */
export const SERIES_HUES = 8;
export type SeriesSlot = number | "None" | "Other";

const MUTED = new Set(["no owner", "none", "(none)", "unknown"]);
export const isOtherLabel = (label: string) => /^other\b/i.test(label);
/** A group drawn in a neutral grey instead of a hue. */
export const isNeutralLabel = (label: string) =>
  MUTED.has(label.toLowerCase()) || isOtherLabel(label);

/** Each group's slot: a hue index in order, or a neutral. */
export function seriesSlots(groups: string[]): SeriesSlot[] {
  let hue = 0;
  return groups.map((g) =>
    isOtherLabel(g)
      ? "Other"
      : MUTED.has(g.toLowerCase())
        ? "None"
        : hue++ % SERIES_HUES,
  );
}
