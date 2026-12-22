"use client";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { canonical, navigate, routeParams, routeUrl, statsTab, statsTabs, views } from "../lib/route";
import { tabTitle } from "../lib/doc-title";
import Markdown from "./markdown";
import styles from "./dashboard.module.css";
import {
  Alert,
  Button,
  DiffBlock,
  EmptyState,
  Filter,
  Kbd,
  LabelChips,
  OneLine,
  Panel,
  Skeleton,
  StatusPill,
  Table,
  Tabs,
  Tag,
  Td,
  Th,
  choices,
  ThemeToggle,
  Wordmark,
  cx,
  layerOpen,
  ActionMenu,
} from "../components/ui";
import { ArtifactTable } from "../components/dashboard/artifact-table";
import { useCopy } from "../components/dashboard/copy-actions";
import {
  Store,
  StoreItem,
  storeItemKey,
  useStoreData,
} from "../components/dashboard/store";
import { RunList } from "../components/dashboard/run-card";
import { RunLog } from "../components/dashboard/run-log";
import {
  RoutineBacklink,
  RoutineList,
  RoutinePane,
  routineScope,
  routineStatuses,
  useRoutines,
} from "../components/dashboard/routines";
import { Node } from "../components/dashboard/node";
import { PageHeader } from "../components/dashboard/page-header";
import { SearchBox } from "../components/dashboard/search-box";
import { Access } from "../components/dashboard/access";
import { Settings } from "../components/dashboard/settings";
import { SettingsHint, SetupPrompt } from "../components/dashboard/start-panel";
import {
  HINT_SEEN,
  runtimeMissing,
  runtimeWaitAction,
  runtimeWaitText,
  settingsHintSeen,
  settingsHintShown,
  useSetup,
} from "../lib/setup";
import { ServiceList, ServicePane, useServices } from "../components/dashboard/services";
import { TunnelList, TunnelPane, useTunnels } from "../components/dashboard/tunnels";
import { serviceScope, serviceStates } from "../lib/services";
import { scopeChoices, scopeOf, type Scope } from "../lib/scope";
import { Cost } from "../components/dashboard/cost";
import { Attention } from "../components/dashboard/attention";
import { Stats } from "../components/dashboard/stats";
import { ClusterList } from "../components/dashboard/cluster-list";
import { clusterIds } from "../lib/scatter-cluster";
import { BotList, BotPane, useBots } from "../components/dashboard/bots";
import { NodeChip, NodeList, NodePane, NodePills, useBotNodes, useFleet } from "../components/dashboard/nodes";
import { enrolled, nodePills, taskNode, taskWaitsFor, titleOf, type NodeView } from "../lib/nodes";
import { TaskPlacement } from "../components/dashboard/placement";
import { botLabels, visibleBots } from "../lib/bots";
import { GoalList, GoalPane, useGoals } from "../components/dashboard/goals";
import { Chips, Facts, PaneHeader, StateBadge } from "../components/dashboard/side-pane";
import { SlidePane, usePaneMotion } from "@axe-os/ui";
import { ItemPanePhase } from "../components/dashboard/item-pane-phase";
import { goalScope, goalStateFilters } from "../lib/goals";
import { Dependencies } from "../components/dashboard/dependencies";
import {
  DetailResizer,
  PaneResizer,
} from "../components/dashboard/detail-resizer";
import { usePaneScroll, snapshotPaneScroll } from "../lib/use-pane-scroll";
import { useNavCollapsed } from "../lib/layout";
import { buildLine } from "../lib/version";
import { shareStream, type StreamStatus } from "../lib/shared-stream";
import { useMotionReady } from "../lib/motion";
import {
  type Task,
  type TaskList,
  type TaskRow,
  type Event,
  type Run,
  states,
  mergeTaskList,
  selectTasks,
  taskScope,
  taskSort,
  taskSortColumns,
  selectArtifacts,
  pageNumber,
  isDiff,
} from "../lib/model";
const when = (s: string) =>
  new Date(s).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
// The server's host for the footer ("axe.hlab"); the full URL is the tooltip.
const host = (base: string) => {
  try {
    return new URL(base).host || base;
  } catch {
    return base;
  }
};
const labels = ["Bots", "Tasks", "Nodes", "Routines", "Services", "Tunnels", "Goals", "Store", "Stats", "Access", "Settings"];
// Each list view's title section (components/dashboard/page-header.tsx):
// one line on what it lists, above its search and filters.
const ledes: Record<string, string> = {
  bots: "Your agents: what each is doing now, its board, schedules and runs.",
  tasks: "Work handed to agents, each carried by one session from spec to done.",
  nodes: "Enrolled execution hosts. Each bot runs on one pinned node.",
  routines: "Tasks queued on a schedule, and the tasks each has run.",
  services: "Long-running programs and scheduled commands the node runs for their owners.",
  tunnels: "Services reachable through the portal while their tunnel is open, behind the owner sign-in.",
  goals: "What bots pursue, through hypotheses, tests and the tasks they link.",
};
// Stats' inner tabs (lib/route.ts `statsTabs`): the delivery report, then
// the former Cost, Attention and Node views (task 3033).
const statsLabels = ["Delivery", "Cost", "Attention", "Node"];
// Views (and Stats tabs) that never read the full task list.
const tasklessViews = ["store", "access", "settings", "tunnels", "nodes"];
const tasklessTabs = ["cost", "attention", "node"];
// The current view's name: its label, or a Stats tab's past the first.
function viewLabel(p: URLSearchParams) {
  const view = p.get("view")!;
  const tab = statsTabs.indexOf(statsTab(p));
  return view === "stats" && tab > 0 ? statsLabels[tab] : labels[views.indexOf(view)];
}
// The browser tab names the open item, else the current view or Stats tab,
// e.g. "Axe OS · Cost" (lib/doc-title.ts); app/layout.tsx has the "Axe OS"
// fallback.
function setTabTitle(label: string, item: string | null) {
  document.title = tabTitle(item || label);
}
// "g c", "g a" and "g d" (the former Cost, Attention and Node views) open
// their Stats tab, and "g u" (the former Runtimes view) Settings' Runtimes
// section.
const keys = ["b", "t", "m", "r", "n", "l", "o", "e", "s", "i", "p"];
// The list views whose selected item opens in the item pane, by the URL
// parameter that names it; the list row id is `<param>-<key>`.
const itemParams: Record<string, string> = {
  routines: "routine",
  services: "service",
  tunnels: "tunnel",
  bots: "bot",
  goals: "goal",
  nodes: "node",
};
type Snapshot = {
  tasks: TaskRow[];
};
// True while a URL change made by this app (update) is being rendered; cleared
// after each URL render. A change without it (Back/Forward) is a restore. Kept
// outside React state: the router renders a popstate URL before any listener
// of ours could record it.
let userNavigation = false;
/**
 * A task row's node (task 4143): `waiting for <node>` while it is pending on
 * a node that is not live, else its node, `auto` when its tuples pick among
 * its bot's allowed nodes at dispatch, `-` for no bot.
 */
function TaskNodeCell({
  task,
  placed,
  nodes,
}: {
  task: TaskRow;
  placed: Map<string, string[]> | null;
  nodes: NodeView[] | null;
}) {
  const wait = taskWaitsFor(task, nodes);
  if (wait) return <StateBadge tone="warn">waiting for {titleOf(wait, nodes)}</StateBadge>;
  const node = placed ? taskNode(task, placed) : null;
  if (node) return <NodeChip name={node} title={titleOf(node, nodes)} />;
  const owner = task.owner?.startsWith("bot:") ? placed?.get(task.owner.slice(4)) : undefined;
  return <>{owner && owner.length > 1 ? "auto" : "-"}</>;
}

export default function Dashboard() {
  // The state is the path (view and item) plus the query (lib/route.ts).
  const search = useSearchParams().toString();
  const pathname = usePathname();
  const query = routeParams({ pathname, search: search && "?" + search }).toString();
  const p = new URLSearchParams(query);
  const view = p.get("view")!;
  if (!p.has("state")) p.set("state", "active");
  const selected = p.get("task");
  const watched = p.get("run");
  const botRun = p.get("botrun");
  const overlay = !!(watched || botRun);
  const tab = p.get("tab") || "spec";
  // The embedded UI talks to the server that serves it; `?server=` points a
  // standalone build at another axe server (which must allow it in CORS).
  const base = (
    p.get("server") || (typeof location === "undefined" ? "" : location.origin)
  ).replace(/\/+$/, "");
  const [data, setData] = useState<Snapshot | null>(null);
  // The list rows held and the cursor they are current to: each later read
  // asks only for what changed since (task 3549), also across a task opening
  // or closing.
  const held = useRef<{ base: string; cursor: number; tasks: TaskRow[] } | null>(null);
  const [detail, setDetail] = useState<{
    task: Task;
    events: Event[];
    runs: Run[];
  } | null>(null);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [connection, setConnection] = useState("Connecting");
  const [now, setClock] = useState(() => Date.now());
  // Bumped on every server change (SSE, or polling while disconnected) so views
  // with their own reads (Bots) reload with the task list.
  const [revision, setRevision] = useState(0);
  // The server's build for the footer. Read again whenever the stream
  // (re)connects; a server that now runs another commit serves a newer
  // portal, so the page reloads instead of keeping this bundle (owner #8374:
  // a two-day-old tab still ran a Select fixed since).
  const [build, setBuild] = useState<ReturnType<typeof buildLine>>(null);
  const loadedCommit = useRef<{ base: string; commit: string } | null>(null);
  const live = connection.startsWith("Live");
  useEffect(() => {
    const controller = new AbortController();
    fetch(base + "/api/version", { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((v) => {
        const commit = typeof v?.commit === "string" ? v.commit : null;
        const loaded = loadedCommit.current;
        if (commit && loaded?.base === base && loaded.commit !== commit)
          return location.reload();
        if (commit && loaded?.base !== base) loadedCommit.current = { base, commit };
        const line = buildLine(v);
        if (line) setBuild(line);
      })
      .catch(() => {}); // aborted, or an older server without the endpoint
    return () => controller.abort();
  }, [base, live]);
  const searchRef = useRef<HTMLInputElement>(null);
  const prefix = useRef(0);
  /** Reloads the open view; `full` also refetches a list the view only
   * snapshots (Delivery's task list). */
  const reload = useRef<(full?: boolean) => void>(() => {});
  // Back/Forward restores geometry without animating the detail pane.
  useEffect(() => {
    userNavigation = false;
  }, [query]);
  const update = useCallback(
    (patch: Record<string, string | null>, replace = false) => {
      userNavigation = true;
      const u = new URL(location.href);
      snapshotPaneScroll(u);
      if (u.href !== location.href) history.replaceState(history.state, "", u);
      const q = routeParams(u);
      if (["task", "tab", "blob", "doc", "cluster"].some((k) => k in patch))
        q.delete("detailY");
      if (
        ["view", "owner", "label", "state", "goalstate", "status", "sstate", "q", "sort", "page"].some(
          (k) => k in patch,
        )
      )
        q.delete("listY");
      window.history[replace ? "replaceState" : "pushState"](
        null,
        "",
        routeUrl(navigate(q, patch)),
      );
    },
    [],
  );
  // `/`, `/runtimes` or a parameter the view does not own: its canonical URL.
  useEffect(() => {
    const url = canonical();
    if (url) window.history.replaceState(null, "", url);
  }, [query]);
  // The full task list (`/api/tasks?all=1`, megabytes on a busy server) is
  // fetched only where it is shown: not on the Store and Settings views or
  // the Cost, Attention and Node tabs unless a task is open over them (task
  // 2975).
  const statsSection = view === "stats" ? statsTab(p) : null;
  const tasksNeeded =
    !!selected || !(tasklessViews.includes(view) || tasklessTabs.includes(statsSection || ""));
  // Delivery reads the list once per snapshot (its Refresh button), so a
  // server change there does not refetch it: about one a second on hlab, each
  // megabytes the report ignored (task 3087).
  const tasksLive = !!selected || statsSection !== "delivery";
  useEffect(() => {
    let disposed = false;
    let busy = false;
    let again = false;
    // The first load fetches the list wherever it is needed.
    let listDue = true;
    const controller = new AbortController();
    async function get<T>(path: string): Promise<T> {
      const r = await fetch(base + path, { signal: controller.signal });
      if (!r.ok) throw Error(`${path}: HTTP ${r.status}`);
      return r.json();
    }
    async function load() {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        if (tasksNeeded && (tasksLive || listDue)) {
          const asked = listDue;
          listDue = false;
          const was = held.current?.base === base ? held.current : null;
          const list = await get<TaskList>(
            "/api/tasks?all=1&fields=list" + (was ? "&since=" + was.cursor : ""),
          );
          if (!disposed) {
            const tasks = mergeTaskList(was?.tasks ?? null, list);
            held.current = { base, cursor: list.cursor, tasks };
            // A read asked for (first load, Refresh) always hands over a new
            // list: Stats snapshots on it.
            if (asked || tasks !== was?.tasks)
              setData({ tasks: asked && tasks === was?.tasks ? tasks.slice() : tasks });
            setError("");
          }
        } else if (!disposed) {
          setError("");
        }
        if (selected) {
          try {
            const [task, events, runs] = await Promise.all([
              get<Task>("/api/tasks/" + selected),
              get<Event[]>("/api/tasks/" + selected + "/events"),
              get<Run[]>("/api/runs?task=" + selected + "&limit=1000"),
            ]);
            if (!disposed) {
              setDetail({ task, events, runs });
              setDetailError("");
            }
          } catch (e) {
            if (!disposed) setDetailError(String(e));
          }
        }
      } catch (e) {
        if (!disposed) setError(String(e));
      } finally {
        busy = false;
        if (again && !disposed) {
          again = false;
          void load();
        }
      }
    }
    void load();
    reload.current = (full = false) => {
      if (full) listDue = true;
      setRevision((n) => n + 1);
      void load();
    };
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [base, selected, tasksNeeded, tasksLive]);
  // Server changes: one stream shared by this browser's visible tabs, none in
  // a hidden tab (`shared-stream.ts`, task 2301). Polls while it is down.
  useEffect(() => {
    let status: StreamStatus = "connecting";
    const stop = shareStream(
      base + "/api/stream",
      () => reload.current(),
      (s) => {
        status = s;
        setConnection(
          s === "live"
            ? "Live · SSE"
            : s === "reconnecting"
              ? "Reconnecting · polling 5s"
              : s === "hidden"
                ? "Paused · tab hidden"
                : "Connecting",
        );
      },
    );
    const poll = setInterval(() => {
      if (status === "reconnecting") reload.current();
    }, 5000);
    const tick = setInterval(() => setClock(Date.now()), 1000);
    return () => {
      stop();
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [base]);
  // The list rows carry no detail, so the task search asks the server which
  // details hold it (task 3549); ids and titles match at once meanwhile.
  // `q` reaches the URL once typing pauses (SearchBox), so this asks once per
  // pause; a newer query aborts the older read, and a reply only counts for
  // the query it answers (task 3628).
  const taskQuery = p.get("q") || "";
  const [hits, setHits] = useState<{ q: string; ids: Set<number> } | null>(null);
  const listTasks = data?.tasks;
  useEffect(() => {
    if (!taskQuery || !tasksNeeded) return;
    const controller = new AbortController();
    fetch(base + "/api/tasks?all=1&fields=id&q=" + encodeURIComponent(taskQuery), {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? (r.json() as Promise<number[]>) : null))
      .then((ids) => {
        if (ids && !controller.signal.aborted) setHits({ q: taskQuery, ids: new Set(ids) });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [base, taskQuery, tasksNeeded, listTasks]);
  const searchHits = hits?.q === taskQuery ? hits.ids : null;
  const sorting = taskSort(p.get("sort"));
  // Each task's node is its owner bot's (task 3644): Tasks show it and
  // filter by it once the work spans two nodes.
  const placed = useBotNodes(base, view === "tasks", revision);
  const taskNodes = (data?.tasks || []).map((t) => (placed ? taskNode(t, placed) : null));
  const taskPills = nodePills(taskNodes);
  const nodeFilter = taskPills.length ? p.get("node") || "" : "";
  const filtered = selectTasks(data?.tasks || [], p, searchHits).filter(
    (t) => !nodeFilter || (placed && taskNode(t, placed)) === nodeFilter,
  );
  const page = pageNumber(p);
  const pages = Math.max(1, Math.ceil(filtered.length / 25));
  const rows = filtered.slice((page - 1) * 25, page * 25);
  const focus = Number(p.get("focus"));
  // The detail pane shows a task (`task:<id>`) or, on the Store view, a store
  // item (`blob:<sha256>`, `doc:<path>`), or on Stats the tasks of a scatter
  // dot or cluster (`cluster:<ids>`); a task opened over an item wins.
  const storeItem = view === "store" ? storeItemKey(p) : null;
  const cluster = statsSection === "delivery" ? p.get("cluster") : null;
  const paneItem = selected
    ? `task:${selected}`
    : storeItem || (cluster ? `cluster:${cluster}` : null);
  // The newest open/close/reselect wins; a closing pane keeps the last item
  // mounted (inert) until its transition ends, then unmounts (slide-pane.tsx).
  const { shown: shownItem, phase } = usePaneMotion(paneItem, userNavigation);
  const shown = shownItem?.startsWith("task:") ? shownItem.slice(5) : null;
  const shownCluster = shownItem?.startsWith("cluster:")
    ? clusterIds(shownItem.slice(8))
    : null;
  const shownStore = shownItem && !shown && !shownCluster ? shownItem : null;
  // A task opened from a cluster list keeps the list one step back.
  const clusterCount = clusterIds(cluster).length;
  const store = useStoreData(base, view === "store");
  useMotionReady();
  const listScroll = usePaneScroll(
    query,
    "listY",
    !!data,
    focus ? "task-" + focus : undefined,
  );
  const detailScroll = usePaneScroll(
    query,
    "detailY",
    selected ? detail?.task.id === Number(selected) : !!storeItem || !!cluster,
  );
  // Focus returns to the invoking row before the pane becomes inert; when the
  // row is hidden (phone) or gone, it moves after the list reappears.
  const returnFocus = useRef<string | null>(null);
  const focusReturnTarget = (id: string) => {
    // The invoking control: a task row, or a task link in the routine pane.
    const row = document.querySelector<HTMLElement>(
      `#task-${id} button, [data-open-task="${id}"]`,
    );
    const target =
      row && row.getClientRects().length
        ? row
        : document.getElementById("list-search");
    target?.focus({ preventScroll: !!row });
    return !!target && document.activeElement === target;
  };
  // Closing drops the tab too, so the next task opens on its spec.
  const closeTask = useCallback(() => {
    const id = routeParams().get("task");
    if (!id) return;
    if (
      document.getElementById("task-detail")?.contains(document.activeElement)
    ) {
      returnFocus.current = id;
      // Hidden rows cannot take focus; retried after the list is shown.
      if (focusReturnTarget(id)) returnFocus.current = null;
    }
    update({ task: null, tab: null });
  }, [update]);
  useLayoutEffect(() => {
    if (selected || !returnFocus.current) return;
    focusReturnTarget(returnFocus.current);
    returnFocus.current = null;
  }, [selected]);
  // Closing a store item returns focus to its row.
  const closeStoreItem = useCallback(() => {
    const item = storeItemKey(routeParams());
    if (!item) return;
    if (document.getElementById("store-detail")?.contains(document.activeElement))
      document
        .querySelector<HTMLElement>(`[data-store-item="${CSS.escape(item)}"]`)
        ?.focus();
    update({ blob: null, doc: null });
  }, [update]);
  // Closing a cluster list returns focus to its dot or cluster.
  const closeCluster = useCallback(() => {
    const ids = routeParams().get("cluster");
    if (!ids) return;
    if (document.getElementById("cluster-detail")?.contains(document.activeElement))
      document
        .querySelector<HTMLElement>(`[data-cluster="${CSS.escape(ids)}"]`)
        ?.focus();
    update({ cluster: null, clabel: null });
  }, [update]);
  // Routines, Services, Bots and Goals: the list stays, and the selected
  // item opens in the item pane beside it; a task may stack on its right.
  const itemParam = itemParams[view] || null;
  const itemKey = itemParam ? p.get(itemParam) : null;
  // The item pane opens and closes like the task pane; switching views
  // replaces it at once.
  const itemMotion = usePaneMotion(itemKey, userNavigation, view);
  const shownKey = itemMotion.shown;
  // Tunnels: the view polls them; every other view loads them once to know
  // whether the server has them on (the nav hides the view when it is off,
  // and a Tunnels link falls back to the default view).
  const tunnels = useTunnels(base, view === "tunnels");
  const tunnelsOff = useRef(false);
  useEffect(() => {
    tunnelsOff.current = tunnels.off;
    if (view === "tunnels" && tunnels.off) update({ view: "tasks" }, true);
  }, [view, tunnels.off, update]);
  // The open task's title, else the open service, tunnel, bot or goal by
  // name (a routine's key is only its id).
  const tabItem =
    (selected && detail?.task.id === Number(selected) ? detail.task.title : null) ||
    (view === "routines"
      ? null
      : view === "tunnels"
        ? (tunnels.rows?.find((t) => t.id === itemKey)?.name ?? itemKey)
        : itemKey);
  const label = viewLabel(p);
  useEffect(() => setTabTitle(label, tabItem), [label, tabItem]);
  const routines = useRoutines(base, view === "routines");
  const services = useServices(base, view === "services");
  const bots = useBots(base, view === "bots", revision);
  // Tasks read the fleet for node titles and `waiting for <node>` once
  // they show nodes, or a task is open.
  const fleet = useFleet(base, view === "nodes" || (view === "tasks" && (taskPills.length > 0 || !!shown)), revision);
  // Progressive setup (task 2996): the checklist is in Settings (task 3031);
  // on first onboarding the views hint at it until Settings is opened or the
  // hint hidden (lib/setup.ts `settingsHintShown`).
  const setup = useSetup(base, revision);
  const [hintSeen, setHintSeen] = useState(() => {
    try {
      return typeof localStorage !== "undefined" && !!localStorage.getItem(HINT_SEEN);
    } catch {
      return false;
    }
  });
  const showHint = view !== "settings" && !!setup.value && settingsHintShown(setup.value, hintSeen);
  // Stored on the server and in this browser; when the server write fails,
  // this browser's mark still holds.
  const markHintSeen = () =>
    settingsHintSeen(base)
      .then(setup.refresh, () => {})
      .finally(() => setHintSeen(true));
  const seeHint = () => {
    setHintSeen(true);
    void markHintSeen();
  };
  // Opening Settings ends the hint.
  const visitedSettings = view === "settings" && !!setup.value && !setup.value.dismissed.includes("start_panel");
  useEffect(() => {
    if (visitedSettings) void markHintSeen();
    // Once per visit: the write's own result changes `visitedSettings`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visitedSettings]);
  const waiting = runtimeMissing(setup.value);
  const openRuntimes = () =>
    update({ ...(waiting?.state === "blocked" ? { view: "nodes" } : { view: "settings", section: "runtimes" }), task: null, routine: null, bot: null });
  const goals = useGoals(base, view === "goals", revision);
  // Closing returns focus to the item's row when focus was in the pane (or
  // nowhere), before the pane unmounts.
  const closeItem = useCallback(() => {
    if (!itemParam) return;
    const key = routeParams().get(itemParam);
    if (!key) return;
    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      document.querySelector("[data-item-pane]")?.contains(active)
    )
      document
        .querySelector<HTMLElement>(`#${itemParam}-${CSS.escape(key)} button`)
        ?.focus();
    update({ [itemParam]: null, task: null, tab: null, days: null });
  }, [itemParam, update]);
  // Keyboard opening (Enter on a row) focuses the pane's heading on mount.
  const focusItem = useRef<string | null>(null);
  const openItem = (key: string, keyboard: boolean) => {
    if (!itemParam) return;
    if (keyboard) focusItem.current = key;
    update({ [itemParam]: key, task: null, tab: null, days: null });
  };
  useEffect(() => {
    if (!itemKey || focusItem.current !== itemKey) return;
    focusItem.current = null;
    document.querySelector<HTMLElement>("[data-item-pane] h2")?.focus();
  }, [itemKey]);
  // Keyboard opening moves focus to the detail heading once it is mounted.
  const focusDetail = useRef<number | null>(null);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      // An open dialog, popover or menu owns the keyboard: Esc closes it,
      // not the pane under it (@axe-os/ui layerOpen).
      if (layerOpen()) return;
      if (
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        (e.target instanceof HTMLElement &&
          (e.target.matches("input,textarea,select,[role=combobox]") ||
            e.target.isContentEditable))
      )
        return;
      const overlaid = routeParams();
      if (overlaid.has("run") || overlaid.has("botrun")) return;
      if (e.key === "g") {
        prefix.current = Date.now();
        return;
      }
      if (Date.now() - prefix.current < 1000) {
        const v: Record<string, { view: string; section?: string }> = {
          t: { view: "tasks" },
          v: { view: "tasks" },
          s: { view: "stats" },
          c: { view: "stats", section: "cost" },
          a: { view: "stats", section: "attention" },
          d: { view: "stats", section: "node" },
          u: { view: "settings", section: "runtimes" },
          i: { view: "access" },
          p: { view: "settings" },
          r: { view: "routines" },
          n: { view: "services" },
          l: { view: "tunnels" },
          b: { view: "bots" },
          m: { view: "nodes" },
          o: { view: "goals" },
          e: { view: "store" },
        };
        const to = v[e.key];
        if (to && !(to.view === "tunnels" && tunnelsOff.current)) {
          update({ ...to, task: null, focus: null, page: null, routine: null, service: null, bot: null, goal: null, cluster: null, clabel: null });
          prefix.current = 0;
          return;
        }
      }
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      }
      // Escape closes the topmost pane: the task, then its routine or store
      // item.
      if (e.key === "Escape") {
        const q = routeParams();
        if (q.has("task")) closeTask();
        else if (q.get("view") === "store" && storeItemKey(q)) closeStoreItem();
        else if (q.get("view") === "stats" && q.has("cluster")) closeCluster();
        else closeItem();
      }
      // j/k move between rows of an item list; Enter on a row opens it.
      if (itemParam && (e.key === "j" || e.key === "k")) {
        e.preventDefault();
        const rows = Array.from(
          document.querySelectorAll<HTMLElement>(
            "#list-pane tbody tr[data-interactive]",
          ),
        );
        const i = rows.findIndex((r) => r.contains(document.activeElement));
        const next =
          rows[
            i < 0
              ? 0
              : Math.max(0, Math.min(rows.length - 1, i + (e.key === "j" ? 1 : -1)))
          ];
        next?.querySelector<HTMLElement>("button")?.focus();
      }
      if (view === "tasks") {
        if (e.key === "j" || e.key === "k") {
          e.preventDefault();
          const currentFocus = Number(
            routeParams().get("focus"),
          );
          const i = rows.findIndex((t) => t.id === currentFocus);
          const n = Math.max(
            0,
            Math.min(rows.length - 1, i + (e.key === "j" ? 1 : -1)),
          );
          if (rows[n]) {
            update({ focus: String(rows[n].id) }, true);
          }
        }
        if (e.key === "Enter") {
          const id = routeParams().get("focus");
          if (id) {
            e.preventDefault();
            focusDetail.current = Number(id);
            update({ task: id });
          }
        }
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [rows, focus, view, itemParam, update, closeTask, closeItem, closeStoreItem, closeCluster]);
  // Copies toast on the app-wide stack (copy-actions.tsx).
  const copy = useCopy();
  const activeDetail = detail?.task.id === Number(shown) ? detail : null;
  const detailHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!activeDetail || focusDetail.current !== activeDetail.task.id) return;
    focusDetail.current = null;
    detailHeading.current?.focus();
  }, [activeDetail]);
  const artifacts = selectArtifacts(activeDetail?.events || []);
  // The current list's owners and labels, for the Owner and Label filters.
  const listScopes = (): Scope[] =>
    view === "bots"
      ? visibleBots(bots.bots || [], false).map((b) => scopeOf(null, botLabels(b)))
      : view === "goals"
        ? (goals.goals || []).map(goalScope)
        : view === "routines"
          ? (routines.rows || []).map(routineScope)
          : view === "services"
            ? (services.rows || []).map(serviceScope)
            : view === "tunnels"
              ? (tunnels.rows || []).map((t) => scopeOf(t.owner, []))
              : (data?.tasks || []).map(taskScope);
  const changeFilter = (k: string, v: string) =>
    update({ [k]: v, page: null, focus: null });
  // Search text replaces the current history entry: Back leaves the view,
  // not the search one word at a time (task 3628).
  const changeSearch = (v: string) => update({ q: v || null, page: null, focus: null }, true);
  const openTask = (id: number) => update({ task: String(id) });
  // An item list's "Clear filters": its search and filters, not the view.
  const clearFilters = () =>
    update({ q: null, owner: null, label: null, status: null, sstate: null, goalstate: null, node: null });
  const [collapsed, toggleNav] = useNavCollapsed();
  // Phones show the views as one menu under a button naming the current
  // view (task 3033); it closes on a pick, Escape or a press outside it.
  const [menu, setMenu] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      setMenu(false);
      menuButton.current?.focus();
    };
    const press = (e: PointerEvent) => {
      if (!document.getElementById("app-nav")?.contains(e.target as Node)) setMenu(false);
    };
    window.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", press);
    return () => {
      window.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", press);
    };
  }, [menu]);
  const titles = new Map((data?.tasks || []).map((t) => [t.id, t.title]));
  return (
    <div className={styles.app}>
      {watched && (
        <RunLog
          key={base + watched}
          id={watched}
          base={base}
          onClose={() => update({ run: null })}
          onOpen={update}
        />
      )}
      {botRun && !watched && (
        <RunLog
          key={base + "bot" + botRun}
          id={botRun}
          base={base}
          kind="bot"
          onClose={() => update({ botrun: null })}
          onOpen={update}
        />
      )}
      <aside id="app-nav" className={styles.nav} inert={overlay}>
        <div className={styles.brandRow}>
          <div className={styles.brand}>
            <div className={styles.brandText}>
              <div className={styles.brandName}>
                <Wordmark />
              </div>
              <div className={styles.brandMeta}>Control plane</div>
            </div>
          </div>
          {/* Wide screens only; phones use the top bar. */}
          <Button
            variant="ghost"
            size="sm"
            icon
            className={styles.collapse}
            aria-controls="app-nav"
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
            title={collapsed ? "Expand navigation" : "Collapse navigation"}
            onClick={toggleNav}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.collapseIcon}>
              <path d={collapsed ? "M6 4l4 4-4 4" : "M10 4L6 8l4 4"} />
            </svg>
          </Button>
        </div>
        {/* Phones only; wide screens list the views in the rail. */}
        <Button
          ref={menuButton}
          variant="ghost"
          size="sm"
          className={styles.menuButton}
          aria-controls="app-views"
          aria-expanded={menu}
          aria-label={`Views: ${labels[views.indexOf(view)]}`}
          onClick={() => setMenu(!menu)}
        >
          {labels[views.indexOf(view)]}
          <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.collapseIcon}>
            <path d={menu ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
          </svg>
        </Button>
        <nav id="app-views" className={styles.navList} data-open={menu} aria-label="Views">
          {views.map((v, i) => v === "tunnels" && (tunnels.off || (!tunnels.rows && view !== v)) ? null : (
            <Button
              key={v}
              variant="nav"
              title={`${labels[i]} (g ${keys[i]})`}
              aria-current={view === v ? "page" : undefined}
              onClick={() => {
                setMenu(false);
                update({ view: v, task: null, page: null, focus: null, routine: null, service: null, bot: null, goal: null, cluster: null, clabel: null });
              }}
            >
              <span className={styles.navLabel}>{labels[i]}</span>
              {/* Collapsed rail initial; the accessible name stays the label. */}
              <span aria-hidden className={styles.navGlyph}>
                {labels[i][0]}
              </span>
              {/* Hint only; the accessible name stays the view label. */}
              <span aria-hidden className={styles.hint}>
                <Kbd>g {keys[i]}</Kbd>
              </span>
            </Button>
          ))}
        </nav>
        <footer className={styles.navFoot}>
          {/* One status row (connection, then refresh and the theme icon
              toggle), and one muted line for the server. */}
          <div className={styles.status}>
            <span
              className={styles.connection}
              data-live={live}
              role="status"
              title={connection}
            >
              <span className={styles.navLabel}>{connection}</span>
            </span>
            <span className={styles.footActions}>
              <Button
                variant="ghost"
                icon
                aria-label="Refresh now"
                title="Refresh now"
                onClick={() => reload.current(true)}
              >
                <svg aria-hidden viewBox="0 0 16 16" className={styles.footIcon}>
                  <path d="M13 8a5 5 0 1 1-1.46-3.54" />
                  <path d="M13 2.5V5h-2.5" />
                </svg>
              </Button>
              <ThemeToggle />
            </span>
          </div>
          <span className={cx(styles.serverLine, styles.hideNarrow)} title={`server ${base}`}>
            <span className={styles.mono}>{host(base)}</span>
          </span>
          {build && (
            <span
              className={cx(styles.serverLine, styles.hideNarrow)}
              data-testid="server-version"
            >
              Axe Core <span className={styles.mono}>{build.release}</span>
              {build.short && (
                <>
                  {" ("}
                  {build.href ? (
                    <a
                      className={cx(styles.mono, styles.versionLink)}
                      href={build.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={`Commit ${build.short} on GitHub`}
                    >
                      {build.short}
                    </a>
                  ) : (
                    <span className={styles.mono}>{build.short}</span>
                  )}
                  )
                </>
              )}
            </span>
          )}
        </footer>
      </aside>
      {!collapsed && (
        <PaneResizer
          controls="app-nav"
          label="Resize navigation"
          pane="nav"
          side="prev"
        />
      )}
      <main
        className={cx(
          styles.main,
          (paneItem || itemKey) && styles.hasDetail,
          itemKey && styles.hasItem,
          itemKey && shown && styles.stacked,
          view === "store" && styles.storeView,
        )}
        inert={overlay}
      >
        <div className={styles.workspace}>
          <section
            {...listScroll}
            id="list-pane"
            className={styles.listPane}
            aria-label="Task workspace"
          >
            {showHint && (
              <SettingsHint
                onOpen={() => update({ view: "settings", section: "start", task: null })}
                onDismiss={seeHint}
              />
            )}
            {view !== "stats" && view !== "store" && view !== "settings" && view !== "access" && (
            <PageHeader title={labels[views.indexOf(view)]} lede={ledes[view]} className={styles.pageHeader}>
            <div className={styles.filters}>
              <SearchBox
                key={view}
                compact
                id="list-search"
                ref={searchRef}
                className={styles.search}
                aria-label={`Search ${["routines", "services", "tunnels", "bots", "goals", "nodes"].includes(view) ? view : "tasks"}`}
                placeholder={`Search ${["routines", "services", "tunnels", "bots", "goals", "nodes"].includes(view) ? view : "tasks"}…  /`}
                value={p.get("q") || ""}
                onCommit={changeSearch}
              />
              {(view === "tasks"
                ? ["owner", "label", "state"]
                : view === "nodes"
                  ? []
                : view === "tunnels"
                  ? ["owner"]
                  : view === "bots"
                    ? ["label"]
                    : ["owner", "label"]
              ).map(
                (k) => (
                  <Filter
                    key={k}
                    label={k}
                    aria-label={k}
                    multiple={k !== "state"}
                    value={p.get(k) || ""}
                    onChange={(v) =>
                      changeFilter(k, k === "state" && !v ? "all" : v)
                    }
                    options={[
                      {
                        value: "",
                        label: k === "state" ? "All (incl. done)" : "All",
                      },
                      ...choices(
                        k === "state"
                          ? ["active", "all", ...states]
                          : scopeChoices(listScopes(), k as "owner" | "label", p.get(k)),
                      ),
                    ]}
                  />
                ),
              )}
              {view === "goals" && (
                <Filter
                  label="state"
                  aria-label="goal state"
                  value={p.get("goalstate") || ""}
                  onChange={(v) => changeFilter("goalstate", v)}
                  options={goalStateFilters}
                />
              )}
              {view === "services" && (
                <Filter
                  label="state"
                  aria-label="service state"
                  value={p.get("sstate") || ""}
                  onChange={(v) => changeFilter("sstate", v)}
                  options={[{ value: "", label: "All" }, ...serviceStates.map((v) => ({ value: v, label: v }))]}
                />
              )}
              {view === "routines" && (
                <Filter
                  label="status"
                  aria-label="status"
                  value={p.get("status") || ""}
                  onChange={(v) => changeFilter("status", v)}
                  options={[{ value: "", label: "All" }, ...routineStatuses]}
                />
              )}
              {view === "tasks" && (
                <Filter
                  label="Sort"
                  aria-label="Sort"
                  value={p.get("sort") || "newest"}
                  onChange={(v) => changeFilter("sort", v)}
                  options={[
                    { value: "newest", label: "Newest first" },
                    { value: "oldest", label: "Oldest first" },
                    ...taskSortColumns.flatMap(({ key, label }) => [
                      { value: `${key}:asc`, label: `${label}: ascending` },
                      { value: `${key}:desc`, label: `${label}: descending` },
                    ]),
                  ]}
                />
              )}
            </div>
            </PageHeader>
            )}
            {error && (
              <div className={styles.alert}>
                <Alert>
                  Unable to refresh: {error}. Check the server address and CORS.
                  Retrying automatically.
                </Alert>
              </div>
            )}
            {statsSection && (
              <Tabs
                className={styles.statsTabs}
                aria-label="Stats"
                tabs={statsLabels}
                value={statsLabels[statsTabs.indexOf(statsSection)]}
                onChange={(t) => {
                  const next = statsTabs[statsLabels.indexOf(t)];
                  update({ section: next === "delivery" ? null : next, task: null });
                }}
              />
            )}
            {view === "goals" ? (
              <GoalList
                state={goals}
                params={p}
                onOpen={openItem}
                onClearFilters={clearFilters}
              />
            ) : view === "bots" ? (
              <BotList
                base={base}
                state={bots}
                params={p}
                onOpen={openItem}
                onClearFilters={clearFilters}
                onCreated={(name) => {
                  update({ bot: name, task: null, tab: "settings", days: null });
                  reload.current();
                }}
                onOpenRuntimes={() => update({ view: "settings", section: "runtimes", bot: null, task: null })}
                onNodeFilter={(node) => update({ node })}
              />
            ) : view === "nodes" ? (
              <NodeList
                base={base}
                fleet={fleet}
                params={p}
                onOpen={openItem}
                onClearFilters={() => update({ q: null })}
              />
            ) : view === "routines" ? (
              <>
              {waiting && (
                <SetupPrompt action={runtimeWaitAction(waiting)} onAction={openRuntimes}>
                  No runtime can run yet: routines still fire on time and their tasks wait until a runtime is connected.
                </SetupPrompt>
              )}
              <RoutineList
                state={routines}
                params={p}
                onOpen={(id, keyboard) => openItem(String(id), keyboard)}
                onOpenTask={(id) => update({ task: String(id), tab: null })}
                onOpenServices={() => update({ view: "services", routine: null, task: null, tab: null })}
                onClearFilters={clearFilters}
              />
              </>
            ) : view === "services" ? (
              <ServiceList
                state={services}
                params={p}
                now={now}
                onOpen={openItem}
                onOpenRoutines={() => update({ view: "routines", service: null })}
                onClearFilters={clearFilters}
                onNodeFilter={(node) => update({ node })}
              />
            ) : view === "tunnels" ? (
              <TunnelList
                base={base}
                state={tunnels}
                params={p}
                now={now}
                onOpen={openItem}
                onRange={(range) => update({ range })}
                onClearFilters={clearFilters}
              />
            ) : view === "store" ? (
              <Store
                base={base}
                params={p}
                state={store}
                // Selecting a store item replaces a task opened over it.
                onChange={(patch, replace) =>
                  update(patch.blob || patch.doc ? { ...patch, task: null, tab: null } : patch, replace)
                }
                onOpenTask={(id) => update({ task: String(id), tab: "artifacts" })}
              />
            ) : statsSection === "cost" ? (
              <Cost base={base} params={p} onRange={(patch) => update(patch)} />
            ) : statsSection === "attention" ? (
              <Attention base={base} params={p} onRange={(patch) => update(patch)} />
            ) : statsSection === "node" ? (
              <Node base={base} params={p} onRange={(patch) => update(patch)} />
            ) : view === "access" ? (
              <Access base={base} revision={revision} section={p.get("section")} />
            ) : view === "settings" ? (
              <Settings
                base={base}
                revision={revision}
                setup={setup}
                section={p.get("section")}
                onOpen={(to) => update({ ...to, task: null, routine: null, service: null, bot: null, goal: null })}
              />
            ) : !data ? (
              <Skeleton label="Loading tasks…" lines={6} />
            ) : view === "stats" ? (
              <Stats
                tasks={data.tasks}
                onRefresh={() => reload.current(true)}
                base={base}
                params={p}
                onRange={(patch) => update(patch)}
                onOpenCluster={({ ids, label }) =>
                  update({
                    cluster: ids.join(","),
                    clabel: label,
                    task: null,
                    tab: null,
                  })
                }
              />
            ) : (
              <Panel aria-label="Tasks">
                {waiting && data.tasks.some((t) => t.state === "pending") && (
                  <SetupPrompt action={runtimeWaitAction(waiting)} onAction={openRuntimes}>
                    {waiting.state === "attention"
                      ? `Pending tasks wait: ${waiting.detail || "the runtime needs attention"}.`
                      : "Pending tasks are waiting for a runtime."}
                  </SetupPrompt>
                )}
                <NodePills
                  pills={taskPills.map((x) => (x.value ? { ...x, label: titleOf(x.value, fleet.nodes) } : x))}
                  value={nodeFilter}
                  onChange={(v) => update({ node: v || null, page: null, focus: null })}
                />
                <Table>
                  <thead>
                    <tr>
                      {taskSortColumns.flatMap(({ key, label }) => {
                        const direction = sorting?.key === key ? sorting.direction : null;
                        // Labels sit beside Owner as their own column (not sortable).
                        const labels =
                          key === "owner"
                            ? [
                                <Th key="labels" scope="col" className={styles.optional}>Labels</Th>,
                                ...(taskPills.length
                                  ? [<Th key="node" scope="col" className={styles.optional}>Node</Th>]
                                  : []),
                              ]
                            : [];
                        return [
                          <Th key={key} scope="col"
                            className={key === "owner" || key === "created_at" ? styles.optional : undefined}
                            aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none"}>
                            <Button variant="ghost"
                              aria-label={`Sort by ${label}`}
                              onClick={() => changeFilter("sort", `${key}:${direction === "asc" ? "desc" : "asc"}`)}>
                              {label} <span aria-hidden="true">{direction === "asc" ? "↑" : direction === "desc" ? "↓" : "↕"}</span>
                            </Button>
                          </Th>,
                          ...labels,
                        ];
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((t) => (
                      <tr
                        key={t.id}
                        id={"task-" + t.id}
                        data-interactive=""
                        data-focused={focus === t.id}
                        aria-selected={Number(selected) === t.id}
                        onClick={(e) => {
                          // Keyboard activation of the title button (Enter or
                          // Space) focuses the detail heading; pointers keep focus.
                          if (e.detail === 0) focusDetail.current = t.id;
                          update({ task: String(t.id), focus: String(t.id) });
                        }}
                      >
                        <Td mono className={styles.idCell}>
                          #{t.id}
                        </Td>
                        <Td truncate>
                          {/* Keyboard target; clicks bubble to the row. */}
                          <button
                            type="button"
                            title={t.title}
                            className={styles.taskButton}
                            onFocus={() =>
                              update({ focus: String(t.id) }, true)
                            }
                          >
                            {t.title}
                          </button>
                        </Td>
                        <Td className={styles.optional} data-label="Owner">
                          <OneLine>{t.owner || "-"}</OneLine>
                        </Td>
                        <Td className={styles.optional} data-label="Labels">
                          <LabelChips labels={taskScope(t).labels} />
                        </Td>
                        {taskPills.length > 0 && (
                          <Td className={styles.optional} data-label="Node">
                            <TaskNodeCell task={t} placed={placed} nodes={fleet.nodes} />
                          </Td>
                        )}
                        <Td>
                          <StatusPill task={t} />
                        </Td>
                        <Td mono className={styles.optional}>
                          {new Date(t.created_at).toLocaleDateString()}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
                {!rows.length && (
                  <EmptyState>
                    {data.tasks.length ? (
                      <>
                        No tasks match these filters.{" "}
                        <Button
                          variant="link"
                          onClick={() =>
                            update({
                              q: null,
                              owner: null,
                              label: null,
                              node: null,
                              state: "all",
                              page: null,
                              focus: null,
                            })
                          }
                        >
                          Clear filters
                        </Button>
                      </>
                    ) : (
                      "No tasks yet."
                    )}
                  </EmptyState>
                )}
                <div className={styles.pagination}>
                  <span>
                    {filtered.length} results · Page {page} / {pages}
                  </span>
                  <Button
                    disabled={page <= 1}
                    onClick={() =>
                      update({ page: String(page - 1), focus: null })
                    }
                  >
                    Previous
                  </Button>
                  <Button
                    disabled={page >= pages}
                    onClick={() =>
                      update({ page: String(page + 1), focus: null })
                    }
                  >
                    Next
                  </Button>
                </div>
              </Panel>
            )}
          </section>
          {shownKey && (
            <PaneResizer
              controls={`${itemParam}-detail`}
              label={`Resize ${itemParam} pane`}
              pane="item"
            />
          )}
          <ItemPanePhase value={itemMotion.phase}>
          {shownKey && view === "routines" ? (
            <RoutinePane
              key={base + shownKey}
              base={base}
              id={shownKey}
              state={routines}
              selectedTask={selected}
              onClose={closeItem}
              onOpenTask={(id) => update({ task: String(id), tab: null })}
            />
          ) : shownKey && view === "services" ? (
            <ServicePane
              key={base + shownKey}
              base={base}
              id={shownKey}
              state={services}
              now={now}
              onClose={closeItem}
            />
          ) : shownKey && view === "tunnels" ? (
            <TunnelPane
              key={base + shownKey}
              base={base}
              id={shownKey}
              state={tunnels}
              now={now}
              onClose={closeItem}
            />
          ) : shownKey && view === "bots" ? (
            <BotPane
              key={base + shownKey}
              base={base}
              name={shownKey}
              params={p}
              revision={revision}
              now={now}
              telegram={bots.bots ? (bots.bots.find((b) => b.name === shownKey)?.telegram ?? null) : undefined}
              onClose={closeItem}
              onChange={(patch) => update(patch)}
              onWatch={(id) => update({ botrun: String(id) })}
            />
          ) : shownKey && view === "nodes" ? (
            <NodePane
              key={base + shownKey}
              base={base}
              name={shownKey}
              fleet={fleet}
              params={p}
              onChange={(patch) => update(patch)}
              onClose={closeItem}
              onOpenBot={(bot) => update({ view: "bots", bot, node: null, ntab: null })}
            />
          ) : shownKey && view === "goals" ? (
            <GoalPane
              key={base + shownKey}
              base={base}
              name={shownKey}
              revision={revision}
              selectedTask={selected}
              onClose={closeItem}
              onOpenTask={(id) => update({ task: String(id), tab: null })}
            />
          ) : null}
          </ItemPanePhase>
          {shownItem && (
            <DetailResizer
              controls={
                shown ? "task-detail" : shownCluster ? "cluster-detail" : "store-detail"
              }
            />
          )}
          {shownCluster && (
            <SlidePane
              {...detailScroll}
              id="cluster-detail"
              className={styles.detailPane}
              phase={phase}
              inert={overlay}
              aria-label="Cluster tasks"
            >
              <PaneHeader
                kind={`Cluster · ${shownCluster.length} ${shownCluster.length === 1 ? "task" : "tasks"}`}
                title={p.get("clabel") || "Selected tasks"}
                onClose={closeCluster}
              />
              <ClusterList
                ids={shownCluster}
                tasks={data?.tasks || []}
                onOpen={(id, keyboard) => {
                  if (keyboard) focusDetail.current = id;
                  update({ task: String(id), tab: null });
                }}
              />
            </SlidePane>
          )}
          {shownStore && (
            <SlidePane
              {...detailScroll}
              id="store-detail"
              className={styles.detailPane}
              phase={phase}
              inert={overlay}
              aria-label="Store item"
              innerClassName={styles.storeInner}
            >
              <PaneHeader
                kind={shownStore.startsWith("doc:") ? "Doc" : "Blob"}
                onClose={closeStoreItem}
              />
              <StoreItem
                base={base}
                item={shownStore}
                state={store}
                onOpenTask={(id) => update({ task: String(id), tab: null })}
              />
            </SlidePane>
          )}
          {shown && (
            <SlidePane
              {...detailScroll}
              id="task-detail"
              className={styles.detailPane}
              phase={phase}
              inert={overlay}
              aria-label="Task detail"
            >
              <PaneHeader
                kind={
                  cluster && !itemKey ? (
                    <nav aria-label="Breadcrumb" className={styles.crumbs}>
                      <Button variant="link" className={styles.detailId} onClick={closeTask}>
                        Cluster ({clusterCount})
                      </Button>
                      <span aria-hidden="true" className={styles.detailId}>
                        ›
                      </span>
                      <span aria-current="page" className={styles.detailId}>
                        #{shown}
                      </span>
                    </nav>
                  ) : (
                    `Task #${shown}`
                  )
                }
                badge={activeDetail && <StatusPill task={activeDetail.task} />}
                title={activeDetail ? activeDetail.task.title : undefined}
                headingRef={detailHeading}
                actions={
                  activeDetail && (
                    <ActionMenu
                      label="Task actions"
                      items={[
                        {
                          label: "Copy link",
                          onSelect: () =>
                            void copy(
                              window.location.origin +
                                routeUrl(
                                  new URLSearchParams([
                                    ["view", "tasks"],
                                    ["task", String(activeDetail.task.id)],
                                    ...[...routeParams()].filter(([k]) => k === "server"),
                                  ]),
                                ),
                            ),
                        },
                        { label: "Copy ID", onSelect: () => void copy(String(activeDetail.task.id)) },
                        ...(activeDetail.runs.length
                          ? [
                              {
                                label: "Open latest run log",
                                onSelect: () =>
                                  update({ run: String(Math.max(...activeDetail.runs.map((r) => r.id))) }),
                              },
                            ]
                          : []),
                      ]}
                    />
                  )
                }
                closeLabel={
                  itemKey ? `Back to ${itemParam}` : cluster ? "Back to cluster" : "Close"
                }
                onClose={closeTask}
              />
              {detailError ? (
                <Alert>{detailError}</Alert>
              ) : !activeDetail ? (
                <Skeleton label="Loading task…" lines={8} />
              ) : (
                <>
                  {waiting && activeDetail.task.state === "pending" && (
                    <SetupPrompt action={runtimeWaitAction(waiting)} onAction={openRuntimes}>
                      {runtimeWaitText(waiting)}
                    </SetupPrompt>
                  )}
                  <Facts
                    items={[
                      { label: "Owner", value: <Chips items={activeDetail.task.owner ? [activeDetail.task.owner] : []} /> },
                      { label: "Labels", value: <Chips items={taskScope(activeDetail.task).labels} /> },
                      enrolled(fleet.nodes ?? []).length > 1 && {
                        label: "Node",
                        wide: true,
                        value: (
                          <TaskPlacement
                            key={activeDetail.task.id}
                            base={base}
                            task={activeDetail.task}
                            revision={revision}
                            nodes={fleet.nodes}
                          />
                        ),
                      },
                      { label: "Runs", value: activeDetail.runs.length },
                      { label: "Created", value: when(activeDetail.task.created_at) },
                      { label: "Updated", value: when(activeDetail.task.updated_at) },
                    ]}
                  >
                    <RoutineBacklink
                      key={base + activeDetail.task.id}
                      base={base}
                      task={activeDetail.task.id}
                      onOpen={(id) =>
                        update({ view: "routines", routine: String(id) })
                      }
                    />
                  </Facts>
                  <Dependencies
                    tasks={data?.tasks || []}
                    task={activeDetail.task}
                    onOpen={openTask}
                  />
                  <Tabs
                    className={styles.tabs}
                    tabs={["spec", "events", "runs", "artifacts"]}
                    value={tab}
                    onChange={(t) => update({ tab: t })}
                  />
                  {tab === "runs" ? (
                    <RunList
                      taskContext
                      titles={titles}
                      runs={activeDetail.runs}
                      now={now}
                      onOpen={openTask}
                      onWatch={(id) => update({ run: String(id) })}
                    />
                  ) : tab === "events" ? (
                    activeDetail.events
                      .slice()
                      .reverse()
                      .map((e) => (
                        <article className={styles.event} key={e.id}>
                          <div className={styles.eventHead}>
                            <span className={styles.mono}>
                              {new Date(e.at).toLocaleString()}
                            </span>
                            <Tag>{e.actor}</Tag>
                            <Tag mono>{e.kind}</Tag>
                            {e.from_value || e.to_value ? (
                              <span className={styles.mono}>
                                {e.from_value} → {e.to_value}
                              </span>
                            ) : null}
                          </div>
                          {isDiff(e) ? (
                            <DiffBlock body={e.body || ""} />
                          ) : (
                            <Markdown compact body={e.body || ""} />
                          )}
                        </article>
                      ))
                  ) : tab === "artifacts" ? (
                    <ArtifactTable key={activeDetail.task.id} base={base} events={artifacts} onCopy={copy} />
                  ) : (
                    <article className={styles.spec} aria-label="Spec">
                      <Markdown compact body={activeDetail.task.detail} />
                    </article>
                  )}
                </>
              )}
            </SlidePane>
          )}
        </div>
      </main>
    </div>
  );
}
