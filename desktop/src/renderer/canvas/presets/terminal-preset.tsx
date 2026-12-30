/**
 * Bundled `axe.terminal` preset (`canvas.widget.v1`): a shell on this
 * computer or a node. A new pane asks where the shell should run; nothing but
 * a click or Enter there, or on Reconnect, starts one. After an app restart the pane
 * remembers that it had a shell (`uiState.ran`) and shows that it ended.
 */
import { nodeTitle } from "@axe-os/client-core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@axe-os/ui";
import type { NodesListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { isMacPlatform } from "../../../shared/shortcuts";
import { terminalSource, type TerminalEnd, type TerminalSource } from "../../../shared/terminal";
import { useAxe } from "../../api";
import { useFindSource } from "../../find/find";
import type { FindSource } from "../../find/surface";
import { PaneHeaderSlot } from "../pane-header-slot";
import { TerminalPicker } from "./terminal-picker";
import { TerminalView, type TerminalState } from "./terminal-view";
import styles from "./terminal-preset.module.css";

const HERE = isMacPlatform() ? "This Mac" : "This computer";

/** The keyboard is not in use elsewhere, as in the chat's message box or a find field. */
const keyboardIsFree = () => {
  const el = document.activeElement;
  return !el || el === document.body || (!!el.closest('[data-testid="workspace"]') && !el.closest("[data-find-bar]"));
};

function endText(end: TerminalEnd | null): string {
  if (!end) return "The shell closed with the app.";
  if (end.message) return end.message;
  if (end.failed) return "The shell could not start, or stopped unexpectedly.";
  if (end.signal !== null) return `The shell was stopped (signal ${end.signal}).`;
  return end.code ? `The shell exited with code ${end.code}.` : "The shell exited.";
}

export default function TerminalPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const { paneId } = pane;
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<TerminalView | null>(null);
  const [state, setState] = useState<TerminalState | null>(null);
  const [nodes, setNodes] = useState<NodesListSnapshot | null>(null);
  /** The picker is over the shell. */
  const [choosing, setChoosing] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  useEffect(() => host.hub.subscribe({ kind: "nodes.list" }, setNodes), [host]);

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

  const session = state === "none" ? null : state;
  const shown = state === null ? "loading" : session || pane.uiState?.ran === true ? "shell" : "picker";
  const picking = shown === "picker" || (shown === "shell" && choosing);
  const end = session ? session.end : null;
  const running = !!session && !session.end;
  const bound = terminalSource(pane.bindings);
  const source: TerminalSource = session?.source ?? bound ?? { source: "local" };
  const node = source.source === "node" ? source.nodeId : null;
  const known = nodes?.nodes.find((n) => n.name === node);
  const title = node === null ? "Local" : known ? nodeTitle(known) : node;

  const find = useCallback<FindSource>((report) => view.current!.find.source(report), []);
  useFindSource(shown === "shell" && !picking ? find : null);

  // The canvas is the one that saves; a pane's own window only shows it.
  const ran = !!session;
  useEffect(() => {
    if (!ran || api.widgetRequest) return;
    host.configurePane?.({ mode: "replace", bindings: node === null ? { source: "local" } : { source: "node", nodeId: node } });
    host.setState({ ran: true });
  }, [api, host, ran, node]);

  // The bar below an ended shell takes room.
  useEffect(() => view.current?.fit(), [shown, running, picking]);

  useEffect(() => {
    const take = () => {
      const free = keyboardIsFree();
      setKeyboard(free);
      if (free && shown === "shell" && !picking) view.current?.focus();
    };
    if (host.focused) take();
    return host.onFocusChange?.((focused) => (focused ? take() : setKeyboard(false)));
  }, [host, shown, picking]);

  const start = (from: TerminalSource, owner: boolean) => {
    setChoosing(false);
    view.current?.start(from, owner);
  };
  return (
    <div
      className={styles.preset}
      data-testid={`terminal-preset-${paneId}`}
      data-state={shown === "shell" ? (running ? "running" : "ended") : shown}
      data-choosing={picking ? "" : undefined}
    >
      {shown === "shell" && (
        <PaneHeaderSlot
          primary={
            <button
              type="button"
              className={styles.source}
              data-command="terminal.source"
              data-control="terminal-source"
              aria-expanded={picking}
              title="Switch source"
              onClick={() => setChoosing(!choosing)}
            >
              <span className={styles.dot} data-running={running ? "" : undefined} aria-hidden="true" />
              <span className={styles.name}>{title}</span>
              <span className={styles.where}>{node === null ? HERE : "Node"}</span>
              {running && session.owner && <span className={styles.badge}>Owner</span>}
              <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m3 4.75 3 3 3-3" />
              </svg>
            </button>
          }
        />
      )}
      {/* Always laid out, so that a new shell knows its size. */}
      <div ref={box} className={styles.screen} data-terminal="" tabIndex={-1} aria-label="Terminal" role="group" />
      {shown === "shell" && !running && !picking && (
        <div className={styles.ended} role="status">
          <div>
            <strong>Session ended</strong>
            <p>{node === null ? endText(end) : endText(end).replaceAll(node, title)}</p>
          </div>
          <div className={styles.actions}>
            <Button data-command="terminal.source" data-control="terminal-switch" onClick={() => setChoosing(true)}>
              Switch source
            </Button>
            <Button data-command="terminal.start" data-control="terminal-reconnect" variant="primary" onClick={() => start(source, false)}>
              Reconnect
            </Button>
          </div>
        </div>
      )}
      {(picking || shown === "loading") && (
        <div className={styles.cover}>
          {picking && (
            <TerminalPicker
              // A pane bound anew asks anew, with Owner access off.
              key={JSON.stringify(session?.source ?? bound)}
              here={HERE}
              nodes={nodes}
              suggested={session?.source ?? bound}
              running={running}
              keyboard={keyboard}
              onStart={start}
              onCancel={shown === "shell" ? () => setChoosing(false) : undefined}
            />
          )}
        </div>
      )}
    </div>
  );
}
