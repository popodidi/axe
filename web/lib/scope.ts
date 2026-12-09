// The Owner and Label filters every list view shares (URL keys `owner` and
// `label`): who owns an item and what it is about, replacing the old
// `project` filter (design: axe-project-model.md, section 4).

/** The `owner` filter value for items with no owner. */
export const NO_OWNER = "none";

/** An item's owner (`bot:<name>` or a person; none: null) and labels. */
export type Scope = { owners: string[]; labels: string[] };

/** Labels, each once, empty ones dropped; `project` first when given (it
 * counts as a label until the noun is retired). */
export function labelsOf(labels?: string[] | null, project?: string | null): string[] {
  const out: string[] = [];
  for (const l of [project, ...(labels || [])])
    if (l && !out.includes(l)) out.push(l);
  return out;
}

/** A scope with one owner (or none). */
export const scopeOf = (
  owner: string | null | undefined,
  labels: string[],
): Scope => ({ owners: owner ? [owner] : [], labels });

/** Whether `s` passes the URL's `owner` and `label` filters. */
export function matchesScope(s: Scope, p: URLSearchParams): boolean {
  const owner = p.get("owner");
  const label = p.get("label");
  if (owner && (owner === NO_OWNER ? s.owners.length > 0 : !s.owners.includes(owner)))
    return false;
  return !label || s.labels.includes(label);
}

/** The sorted values of `key` across `items`, plus `none` for owners when
 * some item has none, and the URL's current value (a shared link stays
 * selectable). */
export function scopeChoices(
  items: Scope[],
  key: "owner" | "label",
  current?: string | null,
): string[] {
  const values = new Set<string>();
  for (const s of items) {
    const list = key === "owner" ? s.owners : s.labels;
    list.forEach((v) => values.add(v));
    if (key === "owner" && !list.length) values.add(NO_OWNER);
  }
  if (current) values.add(current);
  return [...values].sort();
}
