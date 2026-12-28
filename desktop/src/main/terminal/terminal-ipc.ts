/**
 * Who may reach a shell: the canvas, for its panes, and a Terminal pane's own
 * window, for that pane alone whatever it names. Every other sender is dropped
 * without a word. Nothing here is recorded (`shared/terminal.ts`).
 */
import type { WebContents } from "electron";
import { CH } from "../../shared/ipc";
import { parseTerminalCall, TERMINAL_WIDGET, type TerminalEvent, type TerminalNews } from "../../shared/terminal";
import { validSender } from "../security";
import type { TerminalManager } from "./terminal-manager";

type Sender = Pick<WebContents, "id" | "send" | "isDestroyed" | "on">;
type Event = { sender: Sender; senderFrame: { url: string; parent?: unknown } | null };
type IpcMainLike = { on(channel: string, fn: (e: Event, ...args: unknown[]) => void): void };
type WindowEntry = { profile: string; paneId: string; store: boolean; widget: { manifest: { id: string } } };

export const terminalKey = (profile: string, paneId: string) => `${profile}/${paneId}`;

export function registerTerminalIpc(
  ipc: IpcMainLike,
  d: {
    app: { rendererFile: string; devServer?: string };
    manager: TerminalManager;
    mainSender(): number | undefined;
    profile(): string | null;
    widgetWindow(sender: number): WindowEntry | undefined;
  },
): void {
  const watched = new Set<number>();
  const keyOf = (sender: number, paneId: string): string | null => {
    if (sender === d.mainSender()) {
      const profile = d.profile();
      return profile && terminalKey(profile, paneId);
    }
    const own = d.widgetWindow(sender);
    return own && !own.store && own.widget.manifest.id === TERMINAL_WIDGET ? terminalKey(own.profile, own.paneId) : null;
  };
  ipc.on(CH.terminal, (e, pane, raw) => {
    const { sender } = e;
    if (!validSender(e.senderFrame, d.app)) return;
    const parsed = parseTerminalCall(pane, raw);
    const key = parsed && keyOf(sender.id, parsed.paneId);
    if (!key) return;
    const { id } = sender;
    if (!watched.has(id)) {
      watched.add(id);
      const gone = () => d.manager.forget(id);
      sender.on("destroyed", () => {
        watched.delete(id);
        gone();
      });
      sender.on("render-process-gone", gone);
      sender.on("did-start-navigation", (n) => n.isMainFrame && !n.isSameDocument && gone());
    }
    const send = (news: TerminalNews) => {
      if (!sender.isDestroyed()) sender.send(CH.terminalEvent, { ...news, paneId: parsed.paneId } satisfies TerminalEvent);
    };
    d.manager.call(key, { id, send }, parsed.call);
  });
}
