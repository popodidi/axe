/**
 * Bundled `axe.terminal` preset (`canvas.widget.v1`): a shell on this
 * computer. A new pane asks where the shell should run; nothing but a click
 * or Enter there, or on Reconnect, starts one. After an app restart the pane
 * remembers that it had a shell (`uiState.ran`) and shows that it ended.
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "@axe-os/ui";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { isMacPlatform } from "../../../shared/shortcuts";
import type { TerminalEnd } from "../../../shared/terminal";
import { useAxe } from "../../api";
import { PaneHeaderSlot } from "../pane-header-slot";
import { TerminalView, type TerminalState } from "./terminal-view";
import styles from "./terminal-preset.module.css";

const HERE = isMacPlatform() ? "This Mac" : "This computer";

/** The keyboard is not in use elsewhere, as in the chat's message box. */
const keyboardIsFree = () => {
  const el = document.activeElement;
  return !el || el === document.body || !!el.closest('[data-testid="workspace"]');
};

function endText(end: TerminalEnd | null): string {
  if (!end) return "The shell closed with the app.";
  if (end.failed) return "The shell could not start, or stopped unexpectedly.";
  if (end.signal !== null) return `The shell was stopped (signal ${end.signal}).`;
  return end.code ? `The shell exited with code ${end.code}.` : "The shell exited.";
}

export default function TerminalPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const { paneId } = pane;
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<TerminalView | null>(null);
  const local = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<TerminalState | null>(null);

  useEffect(() => {
    if (!box.current || !api.onTerminal) return;
    const v = new TerminalView(box.current, api, paneId, {
      state: setState,
      link: (e, url) => host.openResource({ kind: "browser", resource: { url } }, e),
    });
    view.current = v;
    const offs = [host.onResize(() => v.fit()), host.onVisibilityChange((visible) => visible && requestAnimationFrame(() => v.fit()))];
    return () => {
      offs.forEach((off) => off());
      v.dispose();
      view.current = null;
    };
  }, [api, host, paneId]);

  // After the page has taken the theme.
  const { theme } = host;
  useEffect(() => {
    const frame = requestAnimationFrame(() => view.current?.retheme());
    return () => cancelAnimationFrame(frame);
  }, [theme]);

  const shown = state === null ? "loading" : state !== "none" ? "shell" : pane.uiState?.ran === true ? "shell" : "picker";
  const end = state === null || state === "running" ? undefined : state === "none" ? null : state.ended;

  // The canvas is the one that saves; a pane's own window only shows it.
  const ran = state !== null && state !== "none";
  useEffect(() => {
    if (!ran || api.widgetRequest) return;
    host.configurePane?.({ mode: "patch", bindings: { source: "local" } });
    host.setState({ ran: true });
  }, [api, host, ran]);

  // The bar below an ended shell takes room.
  useEffect(() => view.current?.fit(), [shown, end]);

  useEffect(() => {
    const take = () => {
      if (!keyboardIsFree()) return;
      if (shown === "picker") local.current?.focus();
      else if (shown === "shell") view.current?.focus();
    };
    if (host.focused) take();
    return host.onFocusChange?.((focused) => focused && take());
  }, [host, shown]);

  const start = () => view.current?.start();
  return (
    <div className={styles.preset} data-testid={`terminal-preset-${paneId}`} data-state={shown === "shell" ? (end === undefined ? "running" : "ended") : shown}>
      {shown === "shell" && (
        <PaneHeaderSlot
          primary={
            <span className={styles.source}>
              <span className={styles.dot} data-running={end === undefined ? "" : undefined} aria-hidden="true" />
              Local
              <span className={styles.where}>{HERE}</span>
            </span>
          }
        />
      )}
      {/* Always laid out, so that a new shell knows its size. */}
      <div ref={box} className={styles.screen} data-terminal="" tabIndex={-1} aria-label="Terminal" role="group" />
      {shown === "shell" && end !== undefined && (
        <div className={styles.ended} role="status">
          <div>
            <strong>Session ended</strong>
            <p>{endText(end)}</p>
          </div>
          <Button data-command="terminal.start" data-control="terminal-reconnect" variant="primary" onClick={start}>
            Reconnect
          </Button>
        </div>
      )}
      {shown !== "shell" && (
        <div className={styles.cover}>
          {shown === "picker" && (
            <div className={styles.picker}>
              <h2>Choose a shell</h2>
              <p>It ends when you close this pane or quit Axe.</p>
              <button ref={local} type="button" data-command="terminal.start" data-control="terminal-local" className={styles.choice} onClick={start}>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="3" width="10" height="7" rx="1.25" />
                  <path d="M1.5 12.75h13" />
                </svg>
                <span>
                  <strong>Local</strong>
                  <span className={styles.where}>{HERE}</span>
                </span>
                <kbd aria-hidden="true">↵</kbd>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
