/**
 * Settings → App & Client → CLI PATH (axe-desktop-app.md §3.4, §4.3): where
 * `axe` stands on this Mac and what to do about it.
 *
 * - Install: links the bundled `axe` (/usr/local/bin, else ~/.local/bin),
 *   offered only when no manual `axe` exists.
 * - A manual `axe`: kept by default (Keep Manual); "Use Desktop's axe"
 *   switches only after a confirmation that names what is backed up.
 * - Shadowing and not-on-PATH warnings, stale links with Repair (or the
 *   admin command when the folder is root-owned), and Copy Shell Env for
 *   the active profile.
 */
import { AlertDialog, Alert, Button } from "@axe-os/ui";
import { useState } from "react";
import type { CliStatus } from "../../shared/cli";
import { unwrap, useAxe } from "../api";
import { cliSummary, repairable } from "../cli";
import styles from "./cli-path.module.css";

export function CliPath({ status, update, canCopy }: { status: CliStatus | null; update: (s: CliStatus | null, refresh?: boolean) => void; canCopy: boolean }) {
  const api = useAxe();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [confirm, setConfirm] = useState(false);
  if (!status) return <span className={styles.hint}>Looking for axe on your PATH…</span>;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), error: true });
      update(null);
    } finally {
      setBusy(false);
    }
  };
  const install = (replace: boolean) =>
    act(async () => {
      const r = await unwrap(api.installCli({ replace }));
      update(r.status);
      const backed = r.backups.length ? ` (your axe is kept as ${r.backups.join(", ")})` : "";
      setNote({ text: r.changed.length ? `Linked ${r.changed.join(", ")}${backed}` : "Already installed", error: false });
    });
  const repair = () =>
    act(async () => {
      const r = await unwrap(api.repairCli());
      update(r.status);
      setNote({ text: `Repaired ${r.changed.join(", ")}`, error: false });
    });
  const copy = () =>
    act(async () => {
      await unwrap(api.copyShellEnv());
      setNote({ text: "Copied AXE_SERVER and friends: paste them into a terminal", error: false });
    });

  const manual = status.entries.filter((e) => e.kind === "manual");
  const inTargets = manual.filter((e) => e.path === status.targets.system || e.path === status.targets.user);
  const stale = status.entries.filter((e) => e.kind === "stale");
  const ok = !status.blocked;
  return (
    <div className={styles.cli} data-testid="cli-path">
      <span className={styles.summary} role="status" data-shadowed={status.shadowedBy ? "" : undefined}>
        {cliSummary(status)}
      </span>
      {stale.map((e) => (
        <span key={e.path} className={styles.warn}>
          {e.path} points to an Axe Desktop that is not this one{e.link ? ` (${e.link})` : ""}
        </span>
      ))}
      {status.sudo.map((c) => (
        <code key={c} className={styles.code}>
          {c}
        </code>
      ))}
      {status.notOnPath && <code className={styles.code}>{`export PATH="${status.installed?.replace(/\/axe$/, "")}:$PATH"`}</code>}
      <div className={styles.actions}>
        {ok && !status.installed && !manual.length && (
          <Button variant="primary" onClick={() => void install(false)} busy={busy}>
            Install axe in PATH
          </Button>
        )}
        {ok && manual.length > 0 && (
          <Button onClick={() => setConfirm(true)} disabled={busy}>
            Use Desktop&apos;s axe
          </Button>
        )}
        {ok && repairable(status) && (
          <Button onClick={() => void repair()} busy={busy}>
            Repair
          </Button>
        )}
        <Button variant="ghost" onClick={() => void copy()} disabled={busy || !canCopy}>
          Copy Shell Env
        </Button>
        <Button variant="ghost" onClick={() => update(null, true)} disabled={busy}>
          Recheck
        </Button>
      </div>
      {note && (note.error ? <Alert>{note.text}</Alert> : <span className={styles.hint}>{note.text}</span>)}
      <AlertDialog
        open={confirm}
        onOpenChange={setConfirm}
        danger={false}
        title="Use Axe Desktop's axe?"
        description={
          inTargets.length
            ? `${inTargets.map((e) => e.path).join(" and ")} becomes a link to Axe Desktop's axe; your current file is kept beside it as axe.bak.`
            : `Axe Desktop's axe is linked in ${status.targets.system} or ${status.targets.user}. Your axe stays where it is${manual[0] ? ` (${manual[0].path})` : ""}; if your shell finds it first it keeps winning.`
        }
        cancelLabel="Keep Manual"
        confirmLabel="Use Desktop's axe"
        onConfirm={() => install(true)}
      />
    </div>
  );
}
