/**
 * The First-Run picker (axe-desktop-app.md §4.3), centered over the canvas
 * with no wizard steps, and the same form inside "New Profile":
 *
 * 1. This Mac (Local): a local server and node. When a server already
 *    answers on 127.0.0.1:8790 it says so: Desktop attaches without
 *    restarting it.
 * 2. Remote Server: the URL and API key (stored encrypted by Main; the
 *    field is the only place the renderer ever holds it), plus a collapsed
 *    "Also run a local node on this Mac" toggle.
 *
 * Under the two, a line for Axe Cloud users, who have no URL or key to type:
 * their instance's Connect Axe Desktop opens the pairing dialog here.
 *
 * Footer: "Install `axe` command in PATH", checked unless an `axe` of the
 * user's own is found (then Desktop leaves the shell alone; Settings can
 * switch later). It installs before the profile is saved, and never over
 * that manual `axe`.
 *
 * A plain `http:` URL to a host that is not loopback or a LAN shows a
 * warning that the key travels unencrypted; it does not block Connect.
 *
 * Connect tests the server first (offline, rejected key, too old either
 * way) and saves nothing on a failure; a compatible server with fewer
 * capabilities connects quietly.
 */
import { Alert, Button, Input } from "@axe-os/ui";
import { useEffect, useId, useState } from "react";
import { plainHttpRisk, type KeyStore, type ProbeResult } from "../../shared/profiles";
import { unwrap, useAxe } from "../api";
import { keyStoreText } from "../profiles";
import { installText, useCli } from "./cli-path";
import { RELEASES } from "./conn-state";
import styles from "./profile-setup.module.css";

type Mode = "local" | "remote";

/** The Axe Cloud console, where an instance has Connect Axe Desktop. */
export const CLOUD_CONSOLE = "https://cloud.axe-os.io";

/** Shown under a plain `http:` URL to a non-LAN host; Connect still works. */
export const PLAIN_HTTP_WARNING = "Plain http:// to a host outside this Mac or a LAN: the API key and all traffic travel unencrypted";

export function probeMessage(r: ProbeResult): string {
  switch (r.status) {
    case "connected":
      // The version already carries its commit in parentheses: `0.12.0 (476a351)`.
      return r.serverVersion ? `Connected to ${r.host} · ${r.serverVersion}` : `Connected to ${r.host}`;
    case "unauthorized":
      return "The server rejected this API key";
    case "client_too_old":
      return r.detail ?? "This Desktop is too old for the server";
    case "server_too_old":
      return r.detail ?? "The server is too old for this Desktop";
    case "use_stable":
      return r.detail ?? `Use Axe (stable) for ${r.host}`;
    default:
      return r.detail ?? `Can't reach ${r.host}`;
  }
}

export function ProfileSetup({ keyStore, first, onDone }: { keyStore: KeyStore; first: boolean; onDone?: () => void }) {
  const api = useAxe();
  const id = useId();
  const [mode, setMode] = useState<Mode>("local");
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [node, setNode] = useState(false);
  const [nodeKey, setNodeKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; update?: boolean } | null>(null);
  const [localRunning, setLocalRunning] = useState(false);
  const [cli] = useCli();
  // Unset until the user touches it: then the default follows the inspection.
  const [installPick, setInstall] = useState<boolean | null>(null);
  const offerCli = first && cli !== null && cli.bundled !== null && cli.installed === null && cli.owner === null;
  const installCli = offerCli && (installPick ?? !cli.manual);

  useEffect(() => {
    let live = true;
    void api.detectLocalServer().then((r) => live && r.ok && setLocalRunning(r.value.running));
    return () => {
      live = false;
    };
  }, [api]);

  const noKeys = keyStore === "unavailable";
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (installCli) {
        const r = await unwrap(api.installCli());
        if (r.outcome === "manual_present") {
          setError({ text: `${installText(r)}: uncheck "Install axe command in PATH" to continue, or switch later in Settings` });
          return;
        }
      }
      if (mode === "local") {
        await unwrap(api.createProfile({ server: { mode: "local" }, node: { enabled: true } }, true));
      } else {
        const probe = await unwrap(api.testConnection({ url, apiKey: apiKey || undefined }));
        if (probe.status !== "connected") {
          setError({ text: probeMessage(probe), update: probe.status === "client_too_old" });
          return;
        }
        await unwrap(
          api.createProfile(
            { server: { mode: "remote", url, apiKey: apiKey || undefined }, node: { enabled: node, nodeKey: node && nodeKey ? nodeKey : undefined } },
            true,
          ),
        );
      }
      setApiKey("");
      setNodeKey("");
      onDone?.();
    } catch (err) {
      setError({ text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className={first ? styles.card : styles.inline} onSubmit={submit} aria-labelledby={first ? `${id}-title` : undefined} data-testid="profile-setup">
      {first && (
        <header className={styles.head}>
          <h1 id={`${id}-title`} className={styles.title}>
            Welcome to Axe
          </h1>
          <p className={styles.sub}>Where does your axe server run?</p>
        </header>
      )}
      <div className={styles.choices} role="radiogroup" aria-label="Where your axe server runs">
        <label className={styles.choice} data-checked={mode === "local" || undefined}>
          <input type="radio" name={`${id}-mode`} value="local" checked={mode === "local"} onChange={() => setMode("local")} />
          <span className={styles.choiceTitle}>This Mac (Local)</span>
          <span className={styles.choiceSub}>
            {localRunning ? "Existing local server detected — attach without restarting" : "A server and a node on this Mac"}
          </span>
        </label>
        <label className={styles.choice} data-checked={mode === "remote" || undefined}>
          <input type="radio" name={`${id}-mode`} value="remote" checked={mode === "remote"} onChange={() => setMode("remote")} />
          <span className={styles.choiceTitle}>Remote Server</span>
          <span className={styles.choiceSub}>axe on another machine or in the cloud</span>
        </label>
      </div>
      <p className={styles.cloud}>
        Using Axe Cloud? Open your instance and click <b>Connect Axe Desktop</b>.{" "}
        <Button variant="link" onClick={() => void api.openExternal(CLOUD_CONSOLE)}>
          Open Axe Cloud
        </Button>
      </p>
      {mode === "remote" && (
        <div className={styles.fields}>
          <label className={styles.field}>
            <span className={styles.label}>Server URL</span>
            <Input type="url" aria-label="Server URL" required placeholder="https://axe.example.com" value={url} onChange={(e) => setUrl(e.target.value)} autoComplete="off" spellCheck={false} />
            {plainHttpRisk(url) && <span className={styles.hint} role="note">{PLAIN_HTTP_WARNING}</span>}
          </label>
          <label className={styles.field}>
            <span className={styles.label}>API Key</span>
            <Input
              type="password"
              aria-label="API Key"
              className={styles.key}
              placeholder="Paste your API key"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={noKeys}
            />
            <span className={styles.hint}>Create one in Portal → Access</span>
            <span className={styles.hint}>{keyStoreText(keyStore)}</span>
          </label>
          <label className={styles.toggle}>
            <input type="checkbox" checked={node} onChange={(e) => setNode(e.target.checked)} />
            Also run a local node on this Mac
          </label>
          {node && (
            <label className={styles.field}>
              <span className={styles.label}>Node key (optional)</span>
              <Input type="password" aria-label="Node key (optional)" className={styles.key} value={nodeKey} onChange={(e) => setNodeKey(e.target.value)} autoComplete="off" spellCheck={false} disabled={noKeys} />
              <span className={styles.hint}>Leave empty: this Mac enrolls with its own Ed25519 key (a taken name gets -2)</span>
            </label>
          )}
        </div>
      )}
      {error && (
        <Alert>
          {error.text}
          {error.update && (
            <>
              {" "}
              <Button variant="link" onClick={() => void api.openExternal(RELEASES)}>
                Check for App Updates
              </Button>
            </>
          )}
        </Alert>
      )}
      <footer className={styles.footer}>
        {offerCli && (
          <label className={styles.toggle} title={cli.manual ? "Your own axe was found on PATH: Desktop leaves it alone" : undefined}>
            <input type="checkbox" checked={installCli} onChange={(e) => setInstall(e.target.checked)} />
            Install <code>axe</code> command in PATH
            {cli.manual && <span className={styles.hint}>(your own axe stays first)</span>}
          </label>
        )}
        <Button data-control="profile-setup-submit" type="submit" variant="primary" size="md" busy={busy}>
          {mode === "local" ? "Start Local" : "Connect"}
        </Button>
      </footer>
    </form>
  );
}
