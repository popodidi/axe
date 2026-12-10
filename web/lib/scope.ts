// The Owner and Label filters every list view shares (URL keys `owner` and
// `label`): who owns an item and what it is about (design:
// axe-project-model.md, section 4).

/** The `owner` filter value for items with no owner. */
export const NO_OWNER = "none";

/** An item's owner (`bot:<name>` or a person; none: null) and labels. */
export type Scope = { owners: string[]; labels: string[] };

/** Labels, each once, empty ones dropped. */
export function labelsOf(labels?: string[] | null): string[] {
  const out: string[] = [];
  for (const l of labels || [])
    if (l && !out.includes(l)) out.push(l);
  return out;
}

/** A scope with one owner (or none). */
export const scopeOf = (
  owner: string | null | undefined,
  labels: string[],
): Scope => ({ owners: owner ? [owner] : [], labels });

/** A filter's chosen values: the URL keeps a multi-select comma-joined. */
export const filterValues = (p: URLSearchParams, key: string): string[] =>
  (p.get(key) || "").split(",").filter(Boolean);

/** Whether `s` passes the URL's `owner` and `label` filters. Each is a
 * multi-select (owner #8781): an item passes with any chosen owner (`none`:
 * no owner) and any chosen label. */
export function matchesScope(s: Scope, p: URLSearchParams): boolean {
  const owners = filterValues(p, "owner");
  const labels = filterValues(p, "label");
  if (
    owners.length &&
    !owners.some((o) => (o === NO_OWNER ? !s.owners.length : s.owners.includes(o)))
  )
    return false;
  return !labels.length || labels.some((l) => s.labels.includes(l));
}

/** The sorted values of `key` across `items`, plus `none` for owners when
 * some item has none, and the URL's current values (a shared link stays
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
  for (const v of (current || "").split(",")) if (v) values.add(v);
  return [...values].sort();
}
