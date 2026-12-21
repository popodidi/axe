/**
 * The `axe` command in PATH (axe-desktop-app.md §3.4, §4.3):
 *
 * - `useCli`: Main's inspection (every `axe` the shell sees), read on mount.
 * - `CliSettings`: Settings → Axe Desktop → CLI: what `axe` runs in a new
 *   terminal, Install (or Repair a stale link), keep a manual CLI (the
 *   default: nothing changes) or explicitly switch to Desktop's (a confirm,
 *   the old one kept as `axe.bak`), the shadowing warning and the PATH line
 *   to add by hand. Copy Shell Env is a profile tool (settings-dialog.tsx).
 * - `CliBanner`: on launch, a stale link (the app moved or was replaced)
 *   with one-click Repair.
 */
import { AlertDialog, Alert, Button } from "@axe-os/ui";
import { useCallback, useEffect, useState } from "react";
import type { CliInstallOptions, CliInstallResult, CliStatus } from "../../shared/cli";
import { unwrap, useAxe } from "../api";
import banner from "./activation-banner.module.css";
import { Row } from "./settings-parts";
import styles from "./settings-dialog.module.css";

export function useCli(): [CliStatus | null, (s: CliStatus) => void] {
  const api = useAxe();
  const [cli, setCli] = useState<CliStatus | null>(null);
  useEffect(() => {
    let live = true;
    void api.getCli().then((r) => live && r.ok && setCli(r.value));
    return () => {
      live = false;
    };
  }, [api]);
  return [cli, setCli];
}

/** One sentence for what an install did. */
export function installText(r: CliInstallResult): string {
  switch (r.outcome) {
    case "already":
      return `axe is already linked at ${r.path}`;
    case "manual_present":
      return `Left your own axe at ${r.path} as it is`;
    case "owned":
      return "axe in your shell is Axe's; Axe Edge leaves it as it is";
    case "repaired":
      return `Repaired the link at ${r.path}`;
    default:
      return `Linked axe at ${r.path}${r.backup ? ` (yours is kept as ${r.backup})` : ""}`;
  }
}

/** What Copy Shell Env put on the clipboard, by name (never a value). */
export function copiedText(text: string): string {
  const names = [...text.matchAll(/^export (\w+)=/gm)].map((m) => m[1]);
  return `Copied ${names.join(", ")}: paste it in a terminal to point axe at this profile`;
}

/** Plain words for what a new terminal runs. */
export function activeText(cli: CliStatus): string {
  const a = cli.active;
  if (!a) return "No axe on your PATH";
  if (a.kind === "bundled") return `Desktop's axe (${a.path})`;
  if (a.kind === "stale") return `A broken link to an old Axe (${a.path})`;
  if (a.kind === "app") return `Axe's axe (${a.path})`;
  return `Your own axe (${a.path})`;
}

export function CliSettings({ onBusy }: { onBusy?: (b: boolean) => void }) {
  const api = useAxe();
  const [cli, setCli] = useCli();
  const [busy, setBusyState] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean; line?: string } | null>(null);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const setBusy = (b: boolean) => {
    setBusyState(b);
    onBusy?.(b);
  };
  const run = useCallback(
    async (fn: () => Promise<{ text: string; line?: string; status?: CliStatus }>) => {
      setBusy(true);
      setNote(null);
      try {
        const r = await fn();
        if (r.status) setCli(r.status);
        setNote({ text: r.text, error: false, line: r.line });
      } catch (e) {
        setNote({ text: e instanceof Error ? e.message : String(e), error: true });
      } finally {
        setBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api],
  );
  if (!cli) return null;
  const install = (o: CliInstallOptions = {}) =>
    run(async () => {
      const r = await unwrap(api.installCli(o));
      if (r.outcome === "manual_present" || r.outcome === "owned" || !r.offPath) return { text: installText(r), status: r.status };
      const dir = r.path.replace(/\/axe$/, "");
      // Desktop never edits a shell profile: it hands over the line.
      const user = dir === r.status.userDir;
      return {
        text: `${installText(r)}. ${dir} is not on your PATH${user ? ": add this line to your shell profile" : ""}`,
        line: user ? r.status.pathLine : undefined,
        status: r.status,
      };
    });
  const stale = cli.entries.filter((e) => e.kind === "stale");
  const manualActive = cli.active?.kind === "manual";
  const canSwitch = manualActive && cli.bundled !== null && cli.owner === null;

  return (
    <>
      <Row label="CLI PATH" hint="What a new terminal runs">
        <span className={styles.cliActive} data-kind={cli.active?.kind ?? "none"} data-testid="cli">
          {activeText(cli)}
        </span>
      </Row>
      {cli.entries.length > 1 && (
        <ul className={styles.cliList} aria-label="axe commands found">
          {cli.entries.map((e) => (
            <li key={e.path} data-kind={e.kind}>
              <code className={styles.path}>{e.path}</code>
              <span className={styles.hint}>
                {e.kind === "bundled" ? "Desktop's" : e.kind === "stale" ? "stale link" : e.kind === "app" ? "Axe's" : "yours"}
                {e.onPath ? "" : " · not on PATH"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {cli.shadow && (
        <Alert>
          {cli.shadow.by} comes first on your PATH and shadows Desktop&apos;s {cli.shadow.hides}: a new terminal runs {cli.shadow.by}.
        </Alert>
      )}
      <div className={styles.actionsRow}>
        {cli.bundled === null ? (
          <span className={styles.hint}>This build has no bundled axe</span>
        ) : cli.owner !== null ? (
          <span className={styles.hint} data-testid="cli-owner">
            Axe is installed: axe in your shell is Axe&apos;s. Agent runs here use Axe Edge&apos;s own axe.
          </span>
        ) : stale.length > 0 ? (
          <Button
            onClick={() =>
              void run(async () => {
                const r = await unwrap(api.repairCli());
                const failed = r.failed.map((f) => `${f.path}: ${f.error}`).join("; ");
                if (failed) throw new Error(`Could not repair ${failed}`);
                return { text: `Repaired ${r.repaired.join(", ")}`, status: r.status };
              })
            }
            disabled={busy}
          >
            Repair Link
          </Button>
        ) : cli.installed === null ? (
          <Button onClick={() => void install()} disabled={busy}>
            Install axe in PATH
          </Button>
        ) : null}
        {canSwitch && (
          <>
            <span className={styles.hint}>Keeping yours (Desktop runs its own for local daemons)</span>
            <Button variant="ghost" onClick={() => setConfirmSwitch(true)} disabled={busy}>
              Use Desktop&apos;s axe…
            </Button>
          </>
        )}
      </div>
      {note &&
        (note.error ? (
          <Alert>{note.text}</Alert>
        ) : (
          <p className={styles.saved} role="status">
            {note.text}
            {note.line && (
              <>
                {" "}
                <code className={styles.path}>{note.line}</code>{" "}
                <Button variant="link" onClick={() => void api.copyPathLine()}>
                  Copy
                </Button>
              </>
            )}
          </p>
        ))}
      <AlertDialog
        open={confirmSwitch}
        onOpenChange={setConfirmSwitch}
        title="Use Desktop's axe?"
        description={
          cli.active && [cli.userDir + "/axe", "/usr/local/bin/axe"].includes(cli.active.path)
            ? `Your axe at ${cli.active.path} moves to ${cli.active.path}.bak and a link to Desktop's takes its place.`
            : `Your axe at ${cli.active?.path ?? "?"} stays as it is; Desktop links its own in /usr/local/bin or ${cli.userDir}. Yours comes first on PATH until you remove it.`
        }
        confirmLabel="Use Desktop's axe"
        onConfirm={async () => {
          await install({ replaceManual: true });
        }}
      />
    </>
  );
}

export function CliBanner() {
  const api = useAxe();
  const [cli, setCli] = useCli();
  const [error, setError] = useState<string | null>(null);
  const stale = cli?.bundled && !cli.owner ? cli.entries.filter((e) => e.kind === "stale") : [];
  if (!stale.length) return null;
  const text = error ?? `axe at ${stale.map((e) => e.path).join(", ")} points to an old Axe`;
  return (
    <div className={banner.banner} role="alert" data-testid="cli-banner">
      <span title={text}>{text}</span>
      <button
        type="button"
        className={banner.action}
        onClick={() =>
          void unwrap(api.repairCli()).then(
            (r) => (r.failed.length ? setError(`Could not repair ${r.failed.map((f) => f.path).join(", ")}: ${r.failed[0]!.error}`) : setCli(r.status)),
            (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
          )
        }
      >
        Repair
      </button>
    </div>
  );
}
