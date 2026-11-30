// The dashboard's URL: each view has its own path, and the item it shows is a
// path segment (`/tasks`, `/tasks/12`, `/bots/cos`, `/routines/9`, `/cost`);
// every other piece of state (filters, tabs, the task stacked over an item,
// pane scroll) stays a query parameter. The app reads one merged parameter
// set (`view`, the item parameter, then the query), so a legacy link such as
// `/?view=bots&bot=cos` or `/?task=12` reads the same and is rewritten to its
// path (`canonical`). The server serves the page for every view path
// (crates/axe-server/src/web.rs).
export const views = ["tasks", "routines", "services", "bots", "goals", "store", "stats", "cost", "node"];
// The parameter a view's path segment names: its list item, or a task.
export const pathParams: Record<string, string> = {
  tasks: "task",
  routines: "routine",
  services: "service",
  bots: "bot",
  goals: "goal",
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
  if (first && views.includes(first)) {
    p.set("view", first);
    const param = pathParams[first];
    if (param && item) p.set(param, item);
  } else p.set("view", viewOf(p));
  return p;
}
/** The URL (path and query) for state `p`, as `routeParams` reads it. */
export function routeUrl(p: URLSearchParams): string {
  const q = new URLSearchParams(p);
  const view = viewOf(q);
  q.delete("view");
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
/** The canonical URL for `loc`, or null when it already is. A link without a
 * view path (`/`, `/?view=...`, `/?task=12`) also opens on the active tasks. */
export function canonical(loc: Loc = here()): string | null {
  const p = routeParams(loc);
  const first = loc.pathname.split("/").filter(Boolean)[0];
  if (!views.includes(first || "") && p.get("view") === "tasks" && !p.has("state"))
    p.set("state", "active");
  const url = routeUrl(p);
  return url === loc.pathname + loc.search ? null : url;
}
