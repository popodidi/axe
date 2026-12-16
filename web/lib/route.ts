import { costFilters } from "./cost";
// The dashboard's URL: each view has its own path, and the item it shows is a
// path segment (`/tasks`, `/tasks/12`, `/bots/cos`, `/routines/9`,
// `/stats/cost`);
// every other piece of state (filters, tabs, the task stacked over an item,
// pane scroll) stays a query parameter. The app reads one merged parameter
// set (`view`, the item parameter, then the query), so a legacy link such as
// `/?view=bots&bot=cos` or `/?task=12` reads the same and is rewritten to its
// path (`canonical`). The server serves the page for every view path
// (crates/axe-server/src/web.rs).
//
// Each view owns its query parameters (`viewParams`); a URL keeps only its
// view's own and the `shared` ones, so another view's state or an unknown
// parameter is dropped (`routeUrl`), and switching views starts the target
// view clean (`navigate`).
// Bots first: the owner's main touch point (owner #8758, task 3127).
// Nodes third (multi-node phase 3, task 3644): the fleet beside the work.
export const views = ["bots", "tasks", "nodes", "routines", "services", "tunnels", "goals", "store", "stats", "access", "settings"];
/** Stats' inner tabs (`section`, the `/stats/<tab>` path segment); the first,
 * the task delivery report, is the default and has no segment. */
export const statsTabs = ["delivery", "cost", "attention", "node"];
const tabOf = (section: string | null | undefined) =>
  section && statsTabs.includes(section) ? section : "delivery";
/** The Stats tab `p` names, `delivery` for none or an unknown one. */
export const statsTab = (p: URLSearchParams) => tabOf(p.get("section"));
// Former views that are now a section of another (task 3031: Runtimes moved
// into Settings; task 3033: Cost, Attention and Node into Stats): their
// path, `?view=` and `navigate({ view })` land there.
export const movedViews: Record<string, { view: string; section: string }> = {
  runtimes: { view: "settings", section: "runtimes" },
  cost: { view: "stats", section: "cost" },
  attention: { view: "stats", section: "attention" },
  node: { view: "stats", section: "node" },
};
// Former sections now in another view (task 3354: API keys and sessions
// moved from Settings to Access): `/settings?section=keys` lands there.
const movedSections: Record<string, Record<string, string>> = { settings: { keys: "access" } };
/** `p` with a moved view (`view=runtimes`) as the view and section it moved to. */
function unmove(p: URLSearchParams): URLSearchParams {
  const moved = movedViews[p.get("view") || ""];
  if (moved) {
    p.set("view", moved.view);
    p.set("section", moved.section);
  }
  return p;
}
// The parameter a view's path segment names: its list item, or a task.
export const pathParams: Record<string, string> = {
  tasks: "task",
  routines: "routine",
  services: "service",
  tunnels: "tunnel",
  bots: "bot",
  goals: "goal",
  nodes: "node",
  stats: "section",
};
/** Kept on every view and across view switches: `?server=` points a
 * standalone build at another axe server. */
export const shared = ["server"];
// Pane scroll offsets (lib/use-pane-scroll.ts), and a task stacked over the
// view with its tab and run log.
const scroll = ["listY", "detailY"];
const stacked = [...scroll, "task", "tab", "run"];
/** The query parameters each view reads; any other is dropped from its URL. */
export const viewParams: Record<string, string[]> = {
  // `node`: the node filter pills (task 3644), as on Bots.
  tasks: [...stacked, "q", "owner", "label", "state", "sort", "page", "focus", "node"],
  routines: [...stacked, "routine", "q", "owner", "label", "status"],
  // `node`: the node filter pills (task 3724), as on Tasks.
  services: [...stacked, "service", "q", "owner", "label", "sstate", "node"],
  // `range` is its requests chart's.
  tunnels: [...scroll, "tunnel", "q", "owner", "range"],
  // `tab` is also the bot pane's tab; `days` its activity range; `context`
  // its Wakes and Runs filter.
  bots: [...stacked, "bot", "botrun", "days", "context", "q", "label", "node"],
  // `node` is the open node, `ntab` its pane's tab.
  nodes: [...scroll, "node", "ntab", "q"],
  goals: [...stacked, "goal", "q", "owner", "label", "goalstate"],
  store: [...stacked, "kind", "q", "blob", "doc"],
  // Stats' tabs each own theirs (`stats/<tab>`); switching tabs starts the
  // tab clean (`navigate`).
  "stats/delivery": [...stacked, "cluster", "clabel", "owner", "label", "type", "days", "start", "end"],
  "stats/cost": [...scroll, "section", "days", "start", "end", "breakdown", ...costFilters.map((f) => f.param)],
  "stats/attention": [...scroll, "section", "days", "start", "end", "abot"],
  "stats/node": [...scroll, "section", "range", "node"],
  // `section` scrolls to one of its sections (`runtimes`, `start`).
  settings: [...scroll, "section"],
  // `section` scrolls to `iam` or `keys`.
  access: [...scroll, "section"],
};
type Loc = { pathname: string; search: string };
const here = (): Loc =>
  typeof location === "undefined" ? { pathname: "/", search: "" } : location;
const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
// The view a parameter set names: `view`, else a bare `?bot=`/`?goal=` link's.
const viewOf = (p: URLSearchParams) =>
  views.includes(p.get("view") || "")
    ? p.get("view")!
    : p.has("bot")
      ? "bots"
      : p.has("goal")
        ? "goals"
        : "tasks";
/** The dashboard state at `loc` (the current location by default): `view`
 * and its item from the path, the rest from the query. */
export function routeParams(loc: Loc = here()): URLSearchParams {
  const p = new URLSearchParams(loc.search);
  const [first, item] = loc.pathname.split("/").filter(Boolean).map(decode);
  if (first && movedViews[first]) {
    p.set("view", first);
    return unmove(p);
  }
  unmove(p);
  if (first && views.includes(first)) {
    p.set("view", first);
    const param = pathParams[first];
    if (param && item) p.set(param, item);
  } else p.set("view", viewOf(p));
  const to = movedSections[p.get("view")!]?.[p.get("section") || ""];
  if (to) p.set("view", to);
  return p;
}
/** The URL (path and query) for state `p`, as `routeParams` reads it, with
 * only the parameters its view owns. */
export function routeUrl(p: URLSearchParams): string {
  const view = viewOf(p);
  const owned = new Set([...shared, ...viewParams[view === "stats" ? `stats/${statsTab(p)}` : view]]);
  const q = new URLSearchParams([...p].filter(([k]) => owned.has(k)));
  let path = "/" + view;
  const param = pathParams[view];
  const item = param && q.get(param);
  if (item) {
    path += "/" + encodeURIComponent(item);
    q.delete(param);
  }
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}
/** State `p` after `patch` (a null value removes the parameter). Switching
 * to another view, or to another Stats tab, keeps only the `shared`
 * parameters, so no filter, item or pane follows the user to a view that
 * does not use it. */
export function navigate(
  p: URLSearchParams,
  patch: Record<string, string | null>,
): URLSearchParams {
  const moved = patch.view ? movedViews[patch.view] : undefined;
  if (moved) patch = { ...patch, ...moved };
  const view = patch.view || viewOf(p);
  const switching =
    view !== viewOf(p) ||
    (view === "stats" && "section" in patch && tabOf(patch.section) !== statsTab(p));
  const q = switching
    ? new URLSearchParams([...p].filter(([k]) => shared.includes(k) || k === "view"))
    : new URLSearchParams(p);
  for (const [k, v] of Object.entries(patch)) {
    if (v) q.set(k, v);
    else q.delete(k);
  }
  return q;
}
/** The canonical URL for `loc`, or null when it already is: its view path,
 * without parameters the view does not own. A link without a view path
 * (`/`, `/?view=...`, `/?task=12`) also opens on the active tasks. */
export function canonical(loc: Loc = here()): string | null {
  const p = routeParams(loc);
  const first = loc.pathname.split("/").filter(Boolean)[0];
  if (!views.includes(first || "") && !movedViews[first || ""] && p.get("view") === "tasks" && !p.has("state"))
    p.set("state", "active");
  const url = routeUrl(p);
  return url === loc.pathname + loc.search ? null : url;
}
