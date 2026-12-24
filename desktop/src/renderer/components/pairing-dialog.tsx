/**
 * Connect from Axe Cloud: an `axe-desktop://connect?server=…&code=…` link
 * (Cloud Console or the Portal's Connect Axe Desktop; Main checked it)
 * asks "Connect to <host>?". Connecting creates a remote profile for that
 * server and, with "Let agents run on this Mac" (on by default), enrolls this
 * Mac as a node with its own Ed25519 key, using the link's one-time join
 * code. The dialog itself says it without those terms: people come here on
 * their first day. Any web page can open such a link, so nothing reaches the server
 * before the click. A link with a pairing code (`pair=`, `axe token pair`)
 * connects in one step: Main trades the code for this Mac's own API key
 * (`connectPairing`), so no key is typed. Without one, or when the trade
 * fails (used or expired code, an older server), Connect tests the server
 * and asks for its API key when it answers 401. The dialog names the full address, warns that
 * agents do that server's work on this Mac, and starts "Let agents run on
 * this Mac" on only for an Axe Cloud server (`https://*.axe-os.app`). A plain
 * `http://` link to a host outside this Mac or a LAN carries the same
 * unencrypted-traffic note as the setup form. Cancel forgets the link.
 */
import { Alert, Button, Dialog, Input } from "@axe-os/ui";
import { useEffect, useId, useState } from "react";
import { plainHttpRisk, type KeyStore, type PairingRequest, type ProbeResult } from "../../shared/profiles";
import { unwrap, useAxe } from "../api";
import { keyStoreText } from "../profiles";
import { PLAIN_HTTP_WARNING, probeMessage } from "./profile-setup";
import styles from "./pairing-dialog.module.css";

/** Axe Cloud tenant hosts: the node is on by default only for these. */
export const cloudHost = (host: string) => /(^|\.)axe-os\.app$/i.test(host.replace(/:\d+$/, ""));

/** An Axe Cloud server: a tenant host over `https:` only, since a link may
 * now carry plain `http:` to any host. */
export const cloudServer = (req: PairingRequest) => /^https:\/\//i.test(req.server) && cloudHost(req.host);

/** The link waiting for an answer, as Main pushes it. */
export function usePairing(): [PairingRequest | null, () => void] {
  const api = useAxe();
  const [req, setReq] = useState<PairingRequest | null>(null);
  useEffect(() => {
    let live = true;
    const off = api.onPairing((p) => setReq(p));
    void api.getPairing().then((r) => live && r.ok && r.value && setReq((cur) => cur ?? r.value));
    return () => {
      live = false;
      off();
    };
  }, [api]);
  return [req, () => setReq(null)];
}

export function PairingDialog({ req, keyStore, onDone }: { req: PairingRequest; keyStore: KeyStore; onDone: () => void }) {
  const api = useAxe();
  const id = useId();
  const cloud = cloudServer(req);
  const [node, setNode] = useState(cloud);
  const [apiKey, setApiKey] = useState("");
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The pairing code is tried once; after a refusal the dialog is the typed-key one.
  const [paired, setPaired] = useState(!req.pair);
  const needsKey = probe?.status === "unauthorized" || (paired && !!req.pair);

  const close = () => {
    void api.dismissPairing();
    onDone();
  };
  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!paired) {
        setPaired(true);
        const r = await api.connectPairing({ node });
        if (r.ok) return close();
        setError(`${r.error}. Enter an API key for ${req.host} instead.`);
        return;
      }
      // The first contact with the server, after the click. It wants a key: ask.
      const t = await unwrap(api.testConnection({ url: req.server, ...(apiKey ? { apiKey } : {}) }));
      setProbe(t);
      if (t.status === "unauthorized") {
        if (apiKey) setError("The server rejected this API key");
        return;
      }
      await unwrap(
        api.createProfile(
          {
            name: req.host,
            server: { mode: "remote", url: req.server, ...(apiKey ? { apiKey } : {}) },
            node: node ? { enabled: true, ...(req.code ? { joinCode: req.code } : {}) } : { enabled: false },
          },
          true,
        ),
      );
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && close()}
      busy={busy}
      title={`Connect to ${req.host}?`}
      description={`Connects Axe on this Mac to ${cloud ? "your Axe Cloud instance" : "this server"}.`}
      footer={
        <>
          <Button data-control="pairing-cancel" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button data-control="pairing-connect" variant="primary" onClick={() => void connect()} busy={busy} disabled={needsKey && !apiKey}>
            Connect
          </Button>
        </>
      }
    >
      <div className={styles.body} data-testid="pairing">
        <p className={styles.server}>
          <code className={styles.mono}>{req.server}</code>
        </p>
        {!cloud && (
          <p className={styles.warn} role="note">
            Not an Axe Cloud address. Connect only to a server you trust: agents you let run on this Mac do that server&apos;s work.
          </p>
        )}
        {plainHttpRisk(req.server) && (
          <p className={styles.warn} role="note">
            {PLAIN_HTTP_WARNING}.
          </p>
        )}
        <label className={styles.check}>
          <input type="checkbox" aria-labelledby={`${id}-node`} aria-describedby={`${id}-node-hint`} checked={node} onChange={(e) => setNode(e.target.checked)} />
          <span className={styles.checkText}>
            <span id={`${id}-node`}>Let agents run on this Mac</span>
            <span id={`${id}-node-hint`} className={styles.hint}>
              Your bots can then work here too. Change it any time in Settings → Local Node.
            </span>
          </span>
        </label>
        {needsKey && (
          <div className={styles.field}>
            <label htmlFor={`${id}-key`}>API key for {req.host}</label>
            <Input
              id={`${id}-key`}
              type="password"
              className={styles.key}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={keyStore === "unavailable"}
            />
            <span className={styles.hint}>{keyStoreText(keyStore)}</span>
          </div>
        )}
        {probe && probe.status !== "connected" && probe.status !== "unauthorized" && <p className={styles.hint}>{probeMessage(probe)}</p>}
        {error && <Alert>{error}</Alert>}
      </div>
    </Dialog>
  );
}
