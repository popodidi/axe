"use client";
import { Fragment, useId, useRef, useState } from "react";
import type { ApiToken, KeyAccess } from "../../lib/api";
import { copyText, selectText } from "../../lib/clipboard";
import { accessLabel, byResource, kindOf } from "../../lib/iam";
import { useLive } from "../../lib/live-load";
import { localDateTime } from "../../lib/local-time";
import { errorText, portalWrite } from "../../lib/portal-write";
import { getJson } from "../../lib/store";
import {
  Alert,
  AlertDialog,
  Button,
  CopyButton,
  Dialog,
  EmptyState,
  Input,
  Panel,
  Skeleton,
  Table,
  Td,
  Th,
  useToast,
} from "../ui";
import stats from "./stats.module.css";
import styles from "./bot-settings.module.css";
import keys from "./api-keys.module.css";

type Listing = {
  tokens: ApiToken[];
  current: number | null;
  access: KeyAccess[];
};

/** The kinds this card manages: CLI API keys and browser sessions. */
export const shownKinds = ["api_key", "session"];

const kindName = (k: string) => (k === "api_key" ? "API key" : k === "session" ? "Browser session" : k);
const when = (t: string | null) => (t ? localDateTime(Date.parse(t)) : "–");

/**
 * Access → API Keys & Sessions (store doc
 * harvis/docs/decisions/axe-chat-channel.md §3.1, task 3275; in Settings
 * until task 3354): the live CLI API keys and browser sessions with when
 * each was last used and its effective access (task 3371: the server's
 * `access`, `iam::key_access`; a row opens to the permissions it keeps and,
 * when narrowed, those its override removes), a new CLI key in a Dialog
 * whose secret is shown once, and revoke confirmed in an AlertDialog (the
 * row's button never changes, so no column moves). Outcomes are toasts. The
 * same as `axe token list|create|revoke` (`GET/POST/DELETE /api/tokens`).
 */
export function ApiKeys({ base, revision }: { base: string; revision: number }) {
  const [tick, setTick] = useState(0);
  const live = useLive<Listing>(
    async (signal) => {
      const v = await getJson<Partial<Listing>>(`${base}/api/tokens`, {
        signal,
      });
      return {
        tokens: Array.isArray(v.tokens) ? v.tokens : [],
        current: v.current ?? null,
        access: Array.isArray(v.access) ? v.access : [],
      };
    },
    base,
    revision + tick,
  );
  const [minting, setMinting] = useState(false);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);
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
  // The key the revoke dialog names; kept while the dialog closes.
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const ids = useId();
  const toggle = (id: number) =>
    setOpen((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  const toast = useToast();
  const create = async () => {
    setBusy(true);
    setMintError(null);
    try {
      const v = await portalWrite<{ token: ApiToken; secret: string }>(base, "POST", "/api/tokens", {
        label: label.trim() || null,
      });
      setSecret({ id: v.token.id, value: v.secret });
      setLabel("");
    } catch (e) {
      setMintError(errorText(e));
    } finally {
      setBusy(false);
      setTick((n) => n + 1);
    }
  };
  const closeMint = () => setMinting(false);
  const mintButton = useRef<HTMLButtonElement>(null);
  const revoke = async (t: ApiToken) => {
    try {
      await portalWrite(base, "DELETE", `/api/tokens/${t.id}`, { why: "revoked in Access" });
      toast.success(
        t.id === live.value?.current
          ? "Revoked this browser's session: its next request signs it out."
          : `Revoked ${kindName(t.kind).toLowerCase()} ${t.label ?? t.id}.`,
      );
    } finally {
      setTick((n) => n + 1);
    }
  };
  const target = revoking;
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
      <div className={styles.actions}>
        <Button ref={mintButton} variant="primary" onClick={() => setMinting(true)}>
          Create API key…
        </Button>
      </div>
      <Dialog
        open={minting}
        onOpenChange={(o) => !o && closeMint()}
        finalFocus={mintButton}
        onClosed={() => {
          setSecret(null);
          setMintError(null);
        }}
        title={secret ? "Copy your new API key" : "New API key"}
        description={
          secret
            ? "It is shown once. Use it as AXE_TOKEN or in ~/.config/axe/token."
            : "A CLI key for one device; revoke it here any time."
        }
        busy={busy}
        footer={
          secret ? (
            <Button size="md" variant="primary" onClick={closeMint}>
              Done
            </Button>
          ) : (
            <>
              <Button size="md" onClick={closeMint} disabled={busy}>
                Cancel
              </Button>
              <Button size="md" type="submit" form={`${ids}-mint`} variant="primary" busy={busy}>
                Create API key
              </Button>
            </>
          )
        }
      >
        {secret ? (
          <div className={styles.form} role="group" aria-label="New API key secret">
            <div className={styles.actions}>
              <code ref={secretText} data-secret className={keys.secret}>
                {secret.value}
              </code>
              <CopyButton text={secret.value} label="Copy the new API key" onCopy={copy} />
            </div>
            {secret.uncopied && (
              <p role="status" className={styles.note}>
                Select and copy: this browser blocked copying, so the key is selected. Press Ctrl+C (⌘C on a Mac).
              </p>
            )}
          </div>
        ) : (
          <form
            id={`${ids}-mint`}
            className={styles.form}
            aria-label="New API key"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void create();
            }}
          >
            <label className={styles.field}>
              <span>Label</span>
              <Input
                compact
                autoFocus
                aria-label="Label for the new key"
                placeholder="Label, e.g. laptop"
                value={label}
                maxLength={100}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            {mintError && <Alert>{mintError}</Alert>}
          </form>
        )}
      </Dialog>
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
              <Th>Access</Th>
              <Th>Created</Th>
              <Th>Last used</Th>
              <Th>Expires</Th>
              <Th>Actions</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const mine = t.id === live.value?.current;
              const access = live.value?.access.find((a) => a.token === t.id);
              const shown = !!access && open.has(t.id);
              const detail = `${ids}-access-${t.id}`;
              return (
                <Fragment key={t.id}>
                  <tr data-token={t.id} data-kind={t.kind}>
                    <Td primary>{kindName(t.kind)}</Td>
                    <Td>
                      {t.label ?? "–"}
                      {mine && " (this browser)"}
                    </Td>
                    <Td>{t.principal}</Td>
                    <Td data-access={access?.mode}>
                      {access ? (
                        <Button
                          variant="ghost"
                          className={keys.disclosure}
                          aria-expanded={shown}
                          aria-controls={shown ? detail : undefined}
                          title="Show its effective permissions"
                          onClick={() => toggle(t.id)}
                        >
                          <span aria-hidden="true">{shown ? "⌄" : "›"}</span> {accessLabel(t, access)}
                        </Button>
                      ) : (
                        accessLabel(t)
                      )}
                    </Td>
                    <Td>{when(t.created_at)}</Td>
                    <Td>{when(t.last_used_at)}</Td>
                    <Td>{t.expires_at ? when(t.expires_at) : "never"}</Td>
                    <Td>
                      <Button
                        onClick={() => {
                          setRevoking(t);
                          setRevokeOpen(true);
                        }}
                      >
                        Revoke…
                      </Button>
                    </Td>
                  </tr>
                  {shown && (
                    <tr data-access-detail={t.id}>
                      <td colSpan={8}>
                        <AccessDetail id={detail} access={access} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
      )}
      <AlertDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title={target ? `Revoke ${target.label ?? target.id}?` : ""}
        description={
          target?.id === live.value?.current
            ? "This is this browser's session: its next request signs it out."
            : "Its next request is refused. This cannot be undone; create a new key instead."
        }
        cancelLabel="Keep"
        confirmLabel={target?.id === live.value?.current ? "Revoke and sign out" : "Revoke"}
        errorText={errorText}
        onConfirm={() => target && revoke(target)}
      />
    </Panel>
  );
}

/** Grouped permissions: `On <resource>` and its permissions as codes. */
function PermList({ label, perms, removed }: { label: string; perms: KeyAccess["perms"]; removed?: boolean }) {
  const groups = byResource(perms);
  return (
    <section className={keys.group} aria-label={label} data-removed={removed || undefined}>
      <h3>
        {label} ({perms.length})
      </h3>
      {groups.length === 0 ? (
        <p className={styles.note}>None.</p>
      ) : (
        groups.map((g) => (
          <div key={g.resource} className={keys.resource}>
            <span className={keys.on}>On {g.resource === "*" ? "everything (*)" : g.resource}</span>
            <ul className={keys.perms}>
              {g.perms.map((p) => (
                <li key={p}>
                  <code>{p}</code>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}

/** A key's effective access, as the server computes it (`iam::check`'s
 * rule): what it keeps and, when an override narrows it, what the override
 * removes versus its principal. */
function AccessDetail({ id, access }: { id: string; access: KeyAccess }) {
  return (
    <div id={id} className={keys.detail}>
      <p className={styles.note}>
        {access.mode === "owner"
          ? "The owner with no narrower role: every permission on everything."
          : access.mode === "narrowed"
            ? `Acts as ${access.principal}, narrowed by ${access.role}: it keeps only what both allow, never more than ${access.principal} holds.`
            : `Acts as ${access.principal} with that principal's bindings, unchanged.`}
        {kindOf(access.principal) === "bot" &&
          access.perms.some((p) => p.perm === "bot.self" && p.resource === "*") &&
          " Its bot.self on everything reaches only its own bot."}
      </p>
      <div className={keys.groups}>
        <PermList label={access.mode === "narrowed" ? "Keeps" : "Permissions"} perms={access.perms} />
        {access.mode === "narrowed" && (
          <PermList label={`Removed versus ${access.principal}`} perms={access.removed} removed />
        )}
      </div>
    </div>
  );
}
