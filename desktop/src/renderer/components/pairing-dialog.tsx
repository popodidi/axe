/**
 * Connect from Axe Cloud: an `axe-desktop://connect?server=…&code=…` link
 * (Cloud Console or the Portal's Connect Axe Desktop; Main checked it)
 * asks "Connect to <host>?". Connecting creates a remote profile for that
 * server and, with "Also run a local node" (on by default), enrolls this
 * Mac as a node with its own Ed25519 key, using the link's one-time join
 * code. The server's API key is asked for only when the server wants one
 * (the connection test answers 401). Cancel forgets the link.
 */
import { Alert, Button, Dialog, Input } from "@axe-os/ui";
import { useEffect, useId, useState } from "react";
import type { KeyStore, PairingRequest, ProbeResult } from "../../shared/profiles";
import { unwrap, useAxe } from "../api";
import { keyStoreText } from "../profiles";
import { probeMessage } from "./profile-setup";
import styles from "./pairing-dialog.module.css";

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
  const [node, setNode] = useState(true);
  const [apiKey, setApiKey] = useState("");
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Does the server want a key? Ask it once (the link carries none).
  useEffect(() => {
    let live = true;
    void api.testConnection({ url: req.server }).then((r) => live && r.ok && setProbe(r.value));
    return () => {
      live = false;
    };
  }, [api, req.server]);
  const needsKey = probe?.status === "unauthorized";
  const keyPlace = keyStore === "keychain" ? "Keychain" : "the key store";

  const close = () => {
    void api.dismissPairing();
    onDone();
  };
  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      await unwrap(
        api.createProfile(
          {
            name: req.host,
            server: { mode: "remote", url: req.server, ...(apiKey ? { apiKey } : {}) },
            node: node ? { enabled: true, joinCode: req.code } : { enabled: false },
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
      description={
        <>
          Opened from Cloud Console via <code className={styles.mono}>axe-desktop://connect</code>. Creates a remote profile and optionally enrolls this
          Mac as a BYO node.
        </>
      }
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void connect()} busy={busy} disabled={needsKey && !apiKey}>
            Connect profile
          </Button>
        </>
      }
    >
      <div className={styles.body} data-testid="pairing">
        <label className={styles.check}>
          <input type="checkbox" checked={node} onChange={(e) => setNode(e.target.checked)} />
          <span>Also run a local node on this Mac (generates Ed25519 key in {keyPlace})</span>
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
