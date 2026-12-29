/**
 * "Canvas layouts…" (⌘K, the tab rail's menu): save the canvas under a name
 * and open, replace or delete the saved ones (../layouts.ts). Over remote
 * control a bot can save under a new name and open one; replacing and
 * deleting are the owner's.
 */
import { AlertDialog, Button, Dialog, Input, useToast } from "@axe-os/ui";
import { useRef, useState } from "react";
import { LAYOUT_NAME_MAX } from "../../shared/workspace-rc";
import { useAxe } from "../api";
import { useHud, useHudStore } from "../hud-store";
import { canvasIsEmpty, deleteLayout, openLayout, saveLayout, useLayouts, type Layout } from "../layouts";
import { revealCanvas } from "../link-router";
import { itemMenu } from "../link-menu";
import { useWorkspaceStore } from "../workspace-store";
import styles from "./canvas-layouts.module.css";

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** "2 tabs, 5 panes · 12 Dec" */
function about(l: Layout): string {
  const panes = l.canvas.tabs.reduce((n, t) => n + Object.keys(t.panes ?? {}).length, 0);
  const at = new Date(l.at);
  const day = Number.isNaN(at.getTime()) ? "" : ` · ${at.toLocaleDateString([], { day: "numeric", month: "short" })}`;
  return `${count(l.canvas.tabs.length, "tab")}, ${count(panes, "pane")}${day}`;
}

export function CanvasLayouts() {
  const open = useHud((s) => s.layouts);
  const store = useHudStore();
  // Mounted afresh on each open: no name and no error is left from the last.
  return open ? <Layouts onClose={() => store.getState().setLayouts(false)} /> : null;
}

function Layouts({ onClose }: { onClose: () => void }) {
  const api = useAxe();
  const hud = useHudStore();
  const workspace = useWorkspaceStore();
  const toast = useToast();
  const list = useLayouts(true);
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const empty = canvasIsEmpty(workspace);
  const typed = name.trim();
  const same = list?.find((l) => l.name.toLowerCase() === typed.toLowerCase());

  const save = async () => {
    if (!typed || busy || empty) return;
    setBusy(true);
    const r = await saveLayout(api, workspace, typed, !!same);
    setBusy(false);
    setError(r.ok ? null : r.error.message);
    if (r.ok) {
      setName("");
      toast.success(`Saved ${r.value.name}`);
    }
  };
  const show = async (l: Layout) => {
    const r = await openLayout(api, workspace, l.name);
    if (!r.ok) return setError(r.error.message);
    revealCanvas(hud);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title="Canvas layouts" description="A layout keeps the canvas as it is now: its tabs, panes and sizes." initialFocus={input}>
      <form
        className={styles.save}
        data-command="layouts.save"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Input ref={input} data-command="layouts.save" aria-label="Layout name" placeholder={empty ? "The canvas is empty" : "Name this canvas"} maxLength={LAYOUT_NAME_MAX} disabled={empty} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" spellCheck={false} />
        <Button type="submit" variant={same ? "secondary" : "primary"} size="md" busy={busy} disabled={!typed || empty}>
          {same ? "Replace" : "Save"}
        </Button>
      </form>
      {error && (
        <p className={styles.problem} role="alert">
          {error}
        </p>
      )}
      {list && !list.length && <p className={styles.none}>No layouts yet.</p>}
      {!!list?.length && (
        <ul className={styles.list} aria-label="Saved layouts">
          {list.map((l) => {
            const actions = { open: () => void show(l), delete: () => setDeleting(l.name) };
            return (
              <li key={l.name} ref={itemMenu(actions)} className={styles.row}>
                <button type="button" className={styles.open} data-command="layouts.open" onClick={actions.open}>
                  <span className={styles.name}>{l.name}</span>
                  <span className={styles.about}>{about(l)}</span>
                </button>
                <Button variant="ghost" data-command="layouts.delete" aria-label={`Delete ${l.name}`} onClick={actions.delete}>
                  Delete
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <AlertDialog
        data-command="layouts.delete"
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete ${deleting ?? ""}?`}
        description="The canvas and what is in its panes stay."
        confirmLabel="Delete"
        onConfirm={async () => {
          const r = await deleteLayout(api, deleting ?? "");
          if (!r.ok) throw new Error(r.error.message);
        }}
      />
    </Dialog>
  );
}
