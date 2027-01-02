/**
 * What the commands without an argument do (shared/commands.ts), for the
 * title bar, ⌘K and the canvas alike. Remote control sets the same state with
 * a value of its own (rc-ui.ts, rc-app.ts).
 */
import type { CommandId } from "../shared/commands";
import type { AxeApi } from "../shared/ipc";
import { executeChatCommand, narrowFull, type HudStore } from "./hud-store";
import type { WorkspaceStoreApi } from "./workspace-store";

export type CommandWindow = {
  api: Pick<AxeApi, "focusHost" | "setAppSettings" | "checkUpdates">;
  hud: HudStore;
  workspace: WorkspaceStoreApi;
  openSettings(section?: "updates"): void;
};

const RUN = {
  "search.toggle": ({ hud }) => hud.getState().setCmdk(!hud.getState().cmdk),
  "chat.visibility": ({ api, hud }) => void executeChatCommand("toggle_chat_visibility", hud, { focusHost: () => api.focusHost?.() }),
  "chat.layout": ({ api, hud }) => void executeChatCommand("toggle_chat_layout", hud, { focusHost: () => api.focusHost?.() }),
  "sidebar.toggle": ({ hud }) => {
    // Asked for by name (⌘K) while the chat is not full: it is only there.
    if (hud.getState().form !== "full") {
      hud.getState().setForm("full");
      if (narrowFull()) hud.getState().setNarrowRailOpen(true);
      else hud.getState().setRailCollapsed(false);
    } else hud.getState().toggleRail(narrowFull());
  },
  "inbox.open": ({ hud }) => hud.getState().openInbox(),
  "theme.toggle": ({ api }) => void api.setAppSettings({ theme: document.documentElement.dataset.theme === "light" ? "dark" : "light" }),
  "tab.new": ({ hud }) => hud.getState().openCmdkForNewTab(),
  "canvas.undo": ({ workspace }) => void workspace.getState().undo(),
  "canvas.redo": ({ workspace }) => void workspace.getState().redo(),
  "layouts.show": ({ hud }) => hud.getState().setLayouts(true),
  "updates.check": ({ api, openSettings }) => {
    openSettings("updates");
    void api.checkUpdates();
  },
} satisfies Partial<Record<CommandId, (w: CommandWindow) => void>>;

export type RunnableCommand = keyof typeof RUN;
export const isRunnable = (id: string): id is RunnableCommand => Object.hasOwn(RUN, id);
export const runCommand = (id: RunnableCommand, w: CommandWindow): void => RUN[id](w);

/** Whether the command would do nothing now. */
export function commandOff(id: RunnableCommand, w: Pick<CommandWindow, "workspace"> & { inboxEnabled?: boolean }): boolean {
  const { history } = w.workspace.getState();
  return (
    (id === "canvas.undo" && !history.undo.length) ||
    (id === "canvas.redo" && !history.redo.length) ||
    (id === "inbox.open" && w.inboxEnabled === false)
  );
}
