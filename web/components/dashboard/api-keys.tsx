"use client";
import { useRef, useState } from "react";
import type { ApiToken } from "../../lib/api";
import { copyText, selectText } from "../../lib/clipboard";
import { tokenRole, type Binding } from "../../lib/iam";
import { useLive } from "../../lib/live-load";
import { localDateTime } from "../../lib/local-time";
import { errorText, portalWrite } from "../../lib/portal-write";
import { getJson } from "../../lib/store";
import { Alert, Button, CopyButton, EmptyState, Input, Panel, Skeleton, Table, Td, Th } from "../ui";
import stats from "./stats.module.css";
import styles from "./bot-settings.module.css";

type Listing = { tokens: ApiToken[]; current: number | null };

/** The kinds this card manages: CLI API keys and browser sessions. */
export const shownKinds = ["api_key", "session"];

const kindName = (k: string) => (k === "api_key" ? "API key" : k === "session" ? "Browser session" : k);
const when = (t: string | null) => (t ? localDateTime(Date.parse(t)) : "–");

/**
 * Access → API Keys & Sessions (store doc
 * harvis/docs/decisions/axe-chat-channel.md §3.1, task 3275; in Settings
 * until task 3354): the live CLI API keys and browser sessions with when
 * each was last used and the role it acts with (`bindings`: the Access
 * view's, null until loaded), a new CLI key whose secret is shown once, and
 * one-click revoke. The same as `axe token list|create|revoke`
 * (`GET/POST/DELETE /api/tokens`).
 */
export function ApiKeys({
  base,
  revision,
  bindings,
}: {
  base: string;
  revision: number;
  bindings: Binding[] | null;
}) {
  const [tick, setTick] = useState(0);
  const live = useLive<Listing>(
    async (signal) => {
      const v = await getJson<Partial<Listing>>(`${base}/api/tokens`, { signal });
      return { tokens: Array.isArray(v.tokens) ? v.tokens : [], current: v.current ?? null };
    },
    base,
    revision + tick,
  );
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<{ id: number; value: string; uncopied?: boolean } | null>(null);
  const secretText = useRef<HTMLElement>(null);
  // Copy works on plain http too (lib/clipboard.ts); when nothing could
  // copy, the key is selected for Ctrl/Cmd+C (owner #9352).
  const copy = async (text: string) => {
    const ok = await copyText(text);
    setSecret((s) => s && { ...s, uncopied: !ok });
    if (!ok) selectText(secretText.current);
    return ok;
  };
  const [revoking, setRevoking] = useState<number | null>(null);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const act = async (f: () => Promise<string | null>) => {
    setBusy(true);
    setNote(null);
    try {
      const text = await f();
      if (text) setNote({ text });
    } catch (e) {
      setNote({ text: errorText(e), error: true });
    } finally {
      setBusy(false);
      setTick((n) => n + 1);
    }
  };
  const create = () =>
    act(async () => {
      const v = await portalWrite<{ token: ApiToken; secret: string }>(base, "POST", "/api/tokens", {
        label: label.trim() || null,
      });
      setSecret({ id: v.token.id, value: v.secret });
      setLabel("");
      return null;
    });
  const revoke = (t: ApiToken) =>
    act(async () => {
      setRevoking(null);
      await portalWrite(base, "DELETE", `/api/tokens/${t.id}`, { why: "revoked in Access" });
      return t.id === live.value?.current
        ? "Revoked this browser's session: its next request signs it out."
        : `Revoked ${kindName(t.kind).toLowerCase()} ${t.label ?? t.id}.`;
    });
  const rows = (live.value?.tokens ?? []).filter((t) => shownKinds.includes(t.kind));
  return (
    <Panel aria-label="API Keys & Sessions" className={styles.card}>
      <div>
        <h2 id="access-keys" tabIndex={-1}>
          API Keys &amp; Sessions
        </h2>
        <p className={stats.lede}>
          Give each device its own CLI key and revoke any key or browser session here; the change takes effect on its
          next request.
        </p>
      </div>
      <form
        className={styles.actions}
        aria-label="New API key"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Input
          compact
          aria-label="Label for the new key"
          placeholder="Label, e.g. laptop"
          value={label}
          maxLength={100}
          onChange={(e) => setLabel(e.target.value)}
        />
        <Button type="submit" variant="primary" disabled={busy}>
          Create API key
        </Button>
      </form>
      {secret && (
        <div className={styles.form} role="group" aria-label="New API key secret">
          <p className={styles.note}>
            Copy this key now: it is shown once. Use it as <code>AXE_TOKEN</code> or in{" "}
            <code>~/.config/axe/token</code>.
          </p>
          <div className={styles.actions}>
            <code ref={secretText} data-secret>
              {secret.value}
            </code>
            <CopyButton text={secret.value} label="Copy the new API key" onCopy={copy} />
            <Button onClick={() => setSecret(null)}>Done</Button>
          </div>
          {secret.uncopied && (
            <p role="status" className={styles.note}>
              Select and copy: this browser blocked copying, so the key is selected. Press Ctrl+C (⌘C on a Mac).
            </p>
          )}
        </div>
      )}
      {live.error && !live.value ? (
        <Alert>Could not load API keys and sessions: {live.error}</Alert>
      ) : !live.value ? (
        <Skeleton label="Loading API keys and sessions…" lines={2} />
      ) : rows.length === 0 ? (
        <EmptyState>No API keys or browser sessions yet.</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Kind</Th>
              <Th>Label</Th>
              <Th>Principal</Th>
              <Th>Role</Th>
              <Th>Created</Th>
              <Th>Last used</Th>
              <Th>Expires</Th>
              <Th>Actions</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const mine = t.id === live.value?.current;
              return (
                <tr key={t.id} data-token={t.id} data-kind={t.kind}>
                  <Td primary>{kindName(t.kind)}</Td>
                  <Td>
                    {t.label ?? "–"}
                    {mine && " (this browser)"}
                  </Td>
                  <Td>{t.principal}</Td>
                  <Td>{tokenRole(t, bindings)}</Td>
                  <Td>{when(t.created_at)}</Td>
                  <Td>{when(t.last_used_at)}</Td>
                  <Td>{t.expires_at ? when(t.expires_at) : "never"}</Td>
                  <Td>
                    {revoking === t.id ? (
                      <span className={styles.actions} role="group" aria-label={`Revoke ${t.label ?? t.id}?`}>
                        <Button onClick={() => setRevoking(null)}>Keep</Button>
                        <Button variant="primary" disabled={busy} onClick={() => void revoke(t)}>
                          {mine ? "Revoke and sign out" : "Revoke"}
                        </Button>
                      </span>
                    ) : (
                      <Button disabled={busy} onClick={() => setRevoking(t.id)}>
                        Revoke…
                      </Button>
                    )}
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {note &&
        (note.error ? <Alert>{note.text}</Alert> : <p role="status" className={styles.note}>{note.text}</p>)}
    </Panel>
  );
}
