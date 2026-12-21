/**
 * Four-edge canvas workspace tab rail (`top` | `left` | `right` | `bottom`).
 *
 * - Top/bottom remain compact horizontal tab strips with horizontal scroll.
 * - Left/right collapse smoothly into a compact icon rail with tooltips,
 *   selected/focus indicators, and an explicit expand affordance.
 * - Supports keyboard tablist navigation, inline tab rename (double-click or
 *   F2), explicit close button, new tab (+), and rail-edge placement menu.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { PaneInstance } from "../../shared/canvas/contract";
import { collectPaneIds } from "../../shared/canvas/split-tree";
import type { PaneTitle, TabRailPlacement, WorkspaceTab } from "../workspace-store";
import { tabNumberKeycap, type TabNumber } from "../../shared/shortcuts";
import styles from "./canvas-tab-rail.module.css";

function defaultPaneTitle(pane: PaneInstance): string {
  switch (pane.componentId) {
    case "axe.doc":
      return String(pane.bindings.path ?? "Document");
    case "axe.blob":
      return String(
        pane.bindings.name ??
          (typeof pane.bindings.sha256 === "string" ? pane.bindings.sha256.slice(0, 12) : "Blob"),
      );
    case "axe.task":
      return `Task #${String(pane.bindings.taskId ?? "")}`;
    case "axe.chat":
      return `Chat #${String(pane.bindings.chatId ?? "")}`;
    case "axe.browser":
      return typeof pane.bindings.tunnelId === "string"
        ? `Tunnel ${pane.bindings.tunnelId}`
        : String(pane.bindings.url ?? "Browser");
    case "axe.tasks":
      return "Tasks";
    case "axe.cost":
      return "Cost & Usage";
    case "axe.runs":
      return "Runs";
    case "axe.attention":
      return "Attention";
    case "axe.services":
      return "Services";
    case "axe.fleet":
      return "Fleet";
    case "axe.goals":
      return "Goals";
    default:
      return pane.componentId;
  }
}

const OVERVIEWS = new Set(["axe.tasks", "axe.cost", "axe.runs", "axe.attention", "axe.services", "axe.fleet", "axe.goals"]);

export function deriveTabLabel(tab: WorkspaceTab, titles: Record<string, PaneTitle>): string {
  if (tab.title) return tab.title;
  const ids = collectPaneIds(tab.root);
  if (ids.length === 0) return "Canvas";
  const primaryId =
    (tab.focusedPaneId && tab.panes[tab.focusedPaneId] ? tab.focusedPaneId : null) ??
    (tab.lastActivePaneId && tab.panes[tab.lastActivePaneId] ? tab.lastActivePaneId : null) ??
    ids[0];
  const pane = primaryId ? tab.panes[primaryId] : undefined;
  if (!pane) return "Canvas";
  // Overview panes title their scope ("Active", "Last 7 days"); the tab names the view.
  if (OVERVIEWS.has(pane.componentId)) return defaultPaneTitle(pane);
  return titles[pane.paneId]?.title ?? defaultPaneTitle(pane);
}

function primaryComponentKind(tab: WorkspaceTab): string | null {
  const ids = collectPaneIds(tab.root);
  if (ids.length === 0) return null;
  const primaryId =
    (tab.focusedPaneId && tab.panes[tab.focusedPaneId] ? tab.focusedPaneId : null) ??
    (tab.lastActivePaneId && tab.panes[tab.lastActivePaneId] ? tab.lastActivePaneId : null) ??
    ids[0];
  return primaryId ? (tab.panes[primaryId]?.componentId ?? null) : null;
}

function TabKindIcon({ kind }: { kind: string | null }) {
  switch (kind) {
    case "axe.doc":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
          <path d="M9.25 2.5v3h3M5.75 8.25h4.5M5.75 10.75h3" />
        </svg>
      );
    case "axe.task":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="2.75" y="2.75" width="10.5" height="10.5" rx="2.25" />
          <path d="M5.5 8.25 7.25 10 10.75 6" />
        </svg>
      );
    case "axe.blob":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M10.75 4.75 6.5 9a1.5 1.5 0 0 0 2.12 2.12l4.25-4.25a3 3 0 1 0-4.24-4.24L4.25 7a4.5 4.5 0 0 0 6.36 6.36l3.14-3.14" />
        </svg>
      );
    case "axe.chat":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-2.75 2V11H4.5A1.5 1.5 0 0 1 3 9.5v-5Z" />
        </svg>
      );
    case "axe.browser":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.75 8h10.5M8 2.5c1.5 1.5 2.25 3.4 2.25 5.5S9.5 12 8 13.5C6.5 12 5.75 10.1 5.75 8S6.5 4 8 2.5Z" />
        </svg>
      );
    case "axe.tasks":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M6.5 4.25h6.75M6.5 8h6.75M6.5 11.75h6.75" />
          <path d="M2.75 4.25 3.5 5l1.25-1.5M2.75 8l.75.75L4.75 7.25M2.75 11.75l.75.75 1.25-1.5" />
        </svg>
      );
    case "axe.cost":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M2.75 13.25h10.5" />
          <path d="M4.25 13.25v-4M7.25 13.25v-7M10.25 13.25v-5M13.25 13.25V3.5" />
        </svg>
      );
    case "axe.runs":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M1.75 8h2.5l1.5-4 3 8 1.75-4h3.75" />
        </svg>
      );
    case "axe.attention":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M8 2.25a4 4 0 0 0-4 4v2.5l-1.25 2.5h10.5L12 8.75v-2.5a4 4 0 0 0-4-4Z" />
          <path d="M6.5 13.25a1.5 1.5 0 0 0 3 0" />
        </svg>
      );
    case "axe.services":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="2.75" y="2.75" width="10.5" height="4.25" rx="1.25" />
          <rect x="2.75" y="9" width="10.5" height="4.25" rx="1.25" />
          <path d="M5.25 4.875h.5M5.25 11.125h.5" />
        </svg>
      );
    case "axe.fleet":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="8" cy="3.75" r="1.75" />
          <circle cx="3.75" cy="12.25" r="1.75" />
          <circle cx="12.25" cy="12.25" r="1.75" />
          <path d="M7.2 5.35 4.6 10.65M8.8 5.35l2.6 5.3M5.5 12.25h5" />
        </svg>
      );
    case "axe.goals":
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" />
          <circle cx="8" cy="8" r="2.5" />
        </svg>
      );
    default:
      return (
        <svg className={styles.tabIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="2.75" y="2.75" width="4.25" height="4.25" rx="1" />
          <rect x="9" y="2.75" width="4.25" height="4.25" rx="1" />
          <rect x="2.75" y="9" width="4.25" height="4.25" rx="1" />
          <rect x="9" y="9" width="4.25" height="4.25" rx="1" />
        </svg>
      );
  }
}

function PlusIcon() {
  return (
    <svg className={styles.ctrlIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

function CloseSmallIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M3 3l6 6M9 3 3 9" />
    </svg>
  );
}

function RailDockIcon({ placement }: { placement: TabRailPlacement }) {
  return (
    <svg className={styles.ctrlIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2" />
      {placement === "top" && <path d="M2.25 5.75h11.5" />}
      {placement === "bottom" && <path d="M2.25 10.25h11.5" />}
      {placement === "left" && <path d="M5.75 2.75v10.5" />}
      {placement === "right" && <path d="M10.25 2.75v10.5" />}
    </svg>
  );
}

function CollapseRailIcon({ placement, collapsed }: { placement: "left" | "right"; collapsed: boolean }) {
  const pointsRight = (placement === "left" && collapsed) || (placement === "right" && !collapsed);
  return (
    <svg className={styles.ctrlIcon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {pointsRight ? <path d="M6.25 4.25 10 8l-3.75 3.75" /> : <path d="M9.75 4.25 6 8l3.75 3.75" />}
    </svg>
  );
}

const PLACEMENTS: { value: TabRailPlacement; label: string }[] = [
  { value: "top", label: "Top" },
  { value: "left", label: "Left" },
  { value: "right", label: "Right" },
  { value: "bottom", label: "Bottom" },
];

export function CanvasTabRail({
  tabs,
  activeTabId,
  titles,
  placement,
  collapsed,
  onSelectTab,
  onCreateTab,
  onCloseTab,
  onRenameTab,
  onSetPlacement,
  onToggleCollapsed,
}: {
  tabs: WorkspaceTab[];
  activeTabId: string;
  titles: Record<string, PaneTitle>;
  placement: TabRailPlacement;
  collapsed: boolean;
  onSelectTab: (tabId: string) => void;
  onCreateTab: () => void;
  onCloseTab: (tabId: string) => void;
  onRenameTab: (tabId: string, title: string | null) => void;
  onSetPlacement: (placement: TabRailPlacement) => void;
  onToggleCollapsed: () => void;
}) {
  const isVertical = placement === "left" || placement === "right";
  const isCollapsed = isVertical && collapsed;
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);

  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const renameInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (editingTabId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [editingTabId]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target) || menuTriggerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const startRename = (tab: WorkspaceTab) => {
    if (isCollapsed) return;
    setEditingTabId(tab.id);
    setDraftTitle(tab.title ?? deriveTabLabel(tab, titles));
  };

  const commitRename = (tabId: string) => {
    onRenameTab(tabId, draftTitle);
    setEditingTabId(null);
  };

  const cancelRename = (tabId: string) => {
    setEditingTabId(null);
    requestAnimationFrame(() => tabRefs.current.get(tabId)?.focus());
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>, index: number, tab: WorkspaceTab) => {
    if (editingTabId === tab.id) return;
    const prevKey = isVertical ? "ArrowUp" : "ArrowLeft";
    const nextKey = isVertical ? "ArrowDown" : "ArrowRight";
    if (e.key === prevKey || e.key === nextKey || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      let nextIdx = index;
      if (e.key === prevKey) nextIdx = (index - 1 + tabs.length) % tabs.length;
      else if (e.key === nextKey) nextIdx = (index + 1) % tabs.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabs.length - 1;
      const nextTab = tabs[nextIdx];
      if (nextTab) {
        onSelectTab(nextTab.id);
        tabRefs.current.get(nextTab.id)?.focus();
      }
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectTab(tab.id);
      return;
    }
    if (e.key === "F2" && !isCollapsed) {
      e.preventDefault();
      startRename(tab);
    }
  };

  if (tabs.length <= 1) return null;

  return (
    <nav
      className={styles.rail}
      data-testid="canvas-tab-rail"
      data-placement={placement}
      data-collapsed={isCollapsed ? "" : undefined}
      aria-label="Canvas workspace tabs"
    >
      {isVertical && (
        <div className={styles.railHeader}>
          {!isCollapsed && <span className={styles.railTitle}>Tabs</span>}
          <button
            type="button"
            className={styles.ctrlBtn}
            data-testid="canvas-tab-rail-collapse"
            aria-label={isCollapsed ? "Expand tab rail" : "Collapse tab rail"}
            aria-expanded={!isCollapsed}
            title={isCollapsed ? "Expand tab rail" : "Collapse tab rail"}
            onClick={onToggleCollapsed}
          >
            <CollapseRailIcon placement={placement} collapsed={isCollapsed} />
          </button>
        </div>
      )}

      <div
        className={styles.tabList}
        role="tablist"
        aria-orientation={isVertical ? "vertical" : "horizontal"}
        aria-label="Canvas tabs"
        data-testid="canvas-tab-list"
      >
        {tabs.map((tab, idx) => {
          const selected = tab.id === activeTabId;
          const label = deriveTabLabel(tab, titles);
          const paneCount = collectPaneIds(tab.root).length;
          const tooltip = paneCount > 1 ? `${label} (${paneCount} panes)` : label;
          // ⌘1-⌘8 select tabs 1-8 and ⌘9 the last one (browser convention).
          const tabNumber: TabNumber | null = idx < 8 ? ((idx + 1) as TabNumber) : idx === tabs.length - 1 ? 9 : null;
          const tabKey = tabNumber ? tabNumberKeycap(tabNumber) : null;
          const isEditing = editingTabId === tab.id && !isCollapsed;

          return (
            <div
              key={tab.id}
              ref={(el) => {
                if (el) tabRefs.current.set(tab.id, el);
                else tabRefs.current.delete(tab.id);
              }}
              role="tab"
              id={`canvas-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`canvas-tabpanel-${tab.id}`}
              aria-label={tooltip}
              tabIndex={selected ? 0 : -1}
              className={styles.tab}
              data-testid={`canvas-tab-${tab.id}`}
              data-tab-id={tab.id}
              title={tabKey ? `${tooltip} (${tabKey})` : tooltip}
              aria-keyshortcuts={tabKey ? tabKey.replace("⌘", "Meta+").replace("Ctrl+", "Control+") : undefined}
              onClick={() => onSelectTab(tab.id)}
              onDoubleClick={() => startRename(tab)}
              onKeyDown={(e) => handleTabKeyDown(e, idx, tab)}
            >
              <TabKindIcon kind={primaryComponentKind(tab)} />
              {!isCollapsed &&
                (isEditing ? (
                  <input
                    ref={renameInputRef}
                    type="text"
                    className={styles.renameInput}
                    data-testid={`canvas-tab-rename-${tab.id}`}
                    aria-label="Rename tab"
                    value={draftTitle}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    onBlur={() => commitRename(tab.id)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitRename(tab.id);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelRename(tab.id);
                      }
                    }}
                  />
                ) : (
                  <>
                    <span className={styles.tabLabel} data-tab-label="">
                      {label}
                    </span>
                    {paneCount > 1 && (
                      <span className={styles.tabCount} aria-hidden="true">
                        {paneCount}
                      </span>
                    )}
                    <button
                      type="button"
                      tabIndex={-1}
                      className={styles.tabClose}
                      data-testid={`canvas-tab-close-${tab.id}`}
                      aria-label={`Close tab ${label}`}
                      title="Close tab"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                    >
                      <CloseSmallIcon />
                    </button>
                  </>
                ))}
            </div>
          );
        })}
      </div>

      <div className={styles.controls}>
        <button
          type="button"
          className={styles.ctrlBtn}
          data-testid="canvas-tab-new"
          aria-label="New canvas tab"
          title="New tab (⌘T)"
          onClick={onCreateTab}
        >
          <PlusIcon />
        </button>

        <div className={styles.menuAnchor}>
          <button
            ref={menuTriggerRef}
            type="button"
            className={styles.ctrlBtn}
            data-testid="canvas-tab-rail-position"
            aria-label="Tab rail position"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={`Tab rail position (${placement})`}
            onClick={() => setMenuOpen((o) => !o)}
          >
            <RailDockIcon placement={placement} />
          </button>

          {menuOpen && (
            <div
              ref={menuRef}
              className={styles.menu}
              role="menu"
              aria-label="Tab rail position"
              data-testid="canvas-tab-rail-menu"
            >
              <div className={styles.menuHeading}>Tab rail edge</div>
              {PLACEMENTS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={placement === opt.value}
                  className={styles.menuItem}
                  data-testid={`canvas-rail-pos-${opt.value}`}
                  onClick={() => {
                    onSetPlacement(opt.value);
                    setMenuOpen(false);
                    menuTriggerRef.current?.focus();
                  }}
                >
                  <span>{opt.label}</span>
                  {placement === opt.value && <span aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}
