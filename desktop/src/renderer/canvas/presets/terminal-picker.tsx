/**
 * Where a Terminal pane's shell runs: this computer or a node, each with why
 * it cannot, and Owner access for the next node shell. It starts off each
 * time: nothing remembers it.
 */
import { nodeTitle } from "@axe-os/client-core";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@axe-os/ui";
import type { NodesListSnapshot } from "@axe-os/data-hub";
import type { NodeSummary } from "../../../shared/api-types";
import { sameSource, type TerminalSource } from "../../../shared/terminal";
import settings from "../../components/settings-dialog.module.css";
import styles from "./terminal-preset.module.css";

const LOCAL: TerminalSource = { source: "local" };

/** Why a node takes no shell now, or null. */
function refusal(n: NodeSummary): string | null {
  if (!n.connected) return "Offline";
  if (n.shell === null) return "Needs an update";
  return n.shell ? null : "Shell turned off";
}

const LaptopIcon = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="10" height="7" rx="1.25" />
    <path d="M1.5 12.75h13" />
  </svg>
);
const NodeIcon = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y="2.5" width="11" height="4.5" rx="1.25" />
    <rect x="2.5" y="9" width="11" height="4.5" rx="1.25" />
    <path d="M5 4.75h.01M5 11.25h.01" />
  </svg>
);

export function TerminalPicker({
  here,
  nodes,
  suggested,
  running,
  keyboard,
  onStart,
  onCancel,
}: {
  /** What this computer is called. */
  here: string;
  nodes: NodesListSnapshot | null;
  /** The source of the last shell, or the one the pane was opened for. */
  suggested: TerminalSource | null;
  /** A shell runs now: a choice ends it. */
  running: boolean;
  /** The pane has the keyboard. */
  keyboard: boolean;
  onStart(source: TerminalSource, owner: boolean): void;
  onCancel?(): void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const ownerId = useId();
  const [owner, setOwner] = useState(false);
  const [chosen, setChosen] = useState<TerminalSource | null>(null);

  const others = (nodes?.nodes ?? []).filter((n) => !n.here);
  // It says nothing of shells: it has none.
  const oldServer = others.length > 0 && others.every((n) => n.shell === undefined);
  const rows = oldServer ? [] : others.map((n) => ({ source: { source: "node", nodeId: n.name } as TerminalSource, title: nodeTitle(n), why: refusal(n) }));
  rows.sort((a, b) => Number(!!a.why) - Number(!!b.why) || a.title.localeCompare(b.title));
  const ready = rows.filter((r) => !r.why);
  const wanted = chosen ?? suggested;
  const at = ready.find((r) => wanted && sameSource(r.source, wanted))?.source ?? LOCAL;
  const atKey = at.source === "node" ? at.nodeId : "";

  useEffect(() => {
    if (keyboard) list.current?.querySelector<HTMLElement>("[data-at]")?.focus();
  }, [keyboard, atKey]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step || !(e.target as Element).closest("[data-source]")) return;
    e.preventDefault();
    const all = [LOCAL, ...ready.map((r) => r.source)];
    setChosen(all[Math.max(0, Math.min(all.length - 1, all.findIndex((s) => sameSource(s, at)) + step))]);
  };
  const choice = (source: TerminalSource, why: string | null) => ({
    type: "button" as const,
    className: styles.choice,
    disabled: !!why,
    "data-source": "",
    "data-at": sameSource(source, at) && !why ? "" : undefined,
    // The focus this picker gives is no choice.
    onFocus: () => sameSource(source, at) || setChosen(source),
    onClick: () => onStart(source, owner && source.source === "node"),
  });

  return (
    <div className={styles.picker} data-command="terminal.start" onKeyDown={onKeyDown}>
      <h2>Choose a shell</h2>
      <p>{running ? "Your choice ends the shell that runs now." : "It ends when you close this pane or quit Axe."}</p>
      <div ref={list}>
        <button data-command="terminal.start" data-control="terminal-local" {...choice(LOCAL, null)}>
          <LaptopIcon />
          <span>
            <strong>Local</strong>
            <span className={styles.where}>{here}</span>
          </span>
          <kbd aria-hidden="true">↵</kbd>
        </button>
        {rows.length > 0 && <h3>Nodes</h3>}
        {rows.map((r) => (
          <button key={r.title + JSON.stringify(r.source)} data-command="terminal.start" data-control="terminal-node" {...choice(r.source, r.why)}>
            <NodeIcon />
            <span>
              <strong>{r.title}</strong>
              {r.why && <span className={`${styles.where} ${styles.why}`}>{r.why}</span>}
            </span>
            {!r.why && <kbd aria-hidden="true">↵</kbd>}
          </button>
        ))}
      </div>
      {oldServer && <p className={styles.note}>To open a shell on a node, update your Axe server.</p>}
      {nodes?.status === "error" && !rows.length && <p className={styles.note}>Your nodes show here when Axe reaches its server.</p>}
      {ready.length > 0 && (
        <div className={styles.owner}>
          <div>
            <strong id={ownerId}>Owner access</strong>
            <p>Lets axe commands in a node’s shell act as you. While that shell is open, bots on the node can usually do the same.</p>
          </div>
          <input
            type="checkbox"
            role="switch"
            className={settings.switch}
            data-command="terminal.owner"
            data-control="terminal-owner"
            aria-labelledby={ownerId}
            checked={owner}
            onChange={(e) => setOwner(e.target.checked)}
          />
        </div>
      )}
      {onCancel && (
        <Button className={styles.cancel} data-command="terminal.source" data-control="terminal-cancel" onClick={onCancel}>
          Cancel
        </Button>
      )}
    </div>
  );
}
