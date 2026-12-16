/**
 * Settings (axe-desktop-app.md §4.3): a floating dialog over the canvas in
 * sections mirroring the architecture, then Updates.
 *
 * 1. Server: a local server's directory (Reveal), listen address and
 *    status, or a remote server's URL, its API key (write-only: the field
 *    is empty and says whether a key is stored) and a connection test.
 * 2. Local Node: on or off, its directory (Reveal), status and node key
 *    (a local server). A remote profile's node enrolls with its own
 *    Ed25519 key (decision D, store doc
 *    harvis/docs/decisions/axe-multi-node-ux.md): its name on the server
 *    (`-2` when the host name was taken), key and status. Turning it off
 *    asks first: it is drained and stopped, and stays enrolled unless
 *    "Also remove" is checked; deleting the profile asks the same.
 * 3. App & Client (global): theme, the Portal, and the `axe` command in
 *    PATH with Copy Shell Env (cli-path.tsx).
 * 4. Updates (global): the update channel and Desktop's own updates
 *    (update-settings.tsx).
 *
 * Profile fields save together; app settings apply at once. Saving a new
 * URL, key or node setting on the active profile reconnects it (Main runs
 * the switch sequence again).
 */
import { AlertDialog, Alert, Button, Dialog, Input } from "@axe-os/ui";
import { useId, useState } from "react";
import { shortKey, type PartStatus, type ProbeResult, type ProfilePatch, type ProfilesState, type ProfileView, type Theme } from "../../shared/profiles";
import type { UpdateState } from "../../shared/updates";
import { unwrap, useAxe } from "../api";
import { keyStoreText } from "../profiles";
import { CliSettings } from "./cli-path";
import { probeMessage } from "./profile-setup";
import styles from "./settings-dialog.module.css";
import { UpdateSettings } from "./update-settings";

export function partText(s: PartStatus, part: "server" | "node"): string {
  switch (s) {
    case "remote":
      return "Remote";
    case "external":
      return "Running (started outside Desktop, which never stops it)";
    case "running":
      return "Running";
    case "stopped":
      return "Stopped: Restart Local Daemons from the menu bar";
    case "unmanaged":
      return part === "server" ? "Not running on this Mac" : "Not managed by Desktop";
    case "failed":
      return "Failed to start";
    default:
      return "Off";
  }
}

type Form = { name: string; url: string; listen: string; apiKey: string; nodeEnabled: boolean; nodeKey: string };
const formOf = (p: ProfileView): Form => ({
  name: p.name,
  url: p.server.mode === "remote" ? p.server.url : "",
  listen: p.server.mode === "local" ? p.server.listen : "",
  apiKey: "",
  nodeEnabled: p.node.enabled,
  nodeKey: "",
});

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return u;
  }
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.label}>{label}</span>
      <div className={styles.value}>{children}</div>
    </div>
  );
}

export function SettingsDialog({
  open,
  onOpenChange,
  state,
  updates = null,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  state: ProfilesState;
  updates?: UpdateState | null;
}) {
  // Mounted afresh on every open (app.tsx keys it), on the active profile.
  const [pid, setPid] = useState<string | null>(state.activation.activeId);
  const [busy, setBusy] = useState(false);
  const p = state.profiles.find((x) => x.id === pid) ?? state.profiles.find((x) => x.id === state.activation.activeId) ?? state.profiles[0];
  if (!p) return null;
  const isActive = p.id === state.activation.activeId;
  return (
    <Dialog open={open} onOpenChange={onOpenChange} wide busy={busy} title="Settings" description={isActive ? `${p.name} (active)` : `${p.name} (idle)`}>
      <ProfileForm
        key={p.id}
        p={p}
        state={state}
        updates={updates}
        pick={setPid}
        onBusy={setBusy}
        onDeleted={() => {
          setPid(null);
          if (state.profiles.length <= 1) onOpenChange(false);
        }}
      />
    </Dialog>
  );
}

function ProfileForm({
  p,
  state,
  updates,
  pick,
  onBusy,
  onDeleted,
}: {
  p: ProfileView;
  state: ProfilesState;
  updates: UpdateState | null;
  pick: (id: string) => void;
  onBusy: (b: boolean) => void;
  onDeleted: () => void;
}) {
  const api = useAxe();
  const uid = useId();
  const a = state.activation;
  const [form, setForm] = useState<Form>(() => formOf(p));
  const [busy, setBusyState] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Turning the node off: drained and stopped; also removed on the server when checked. */
  const [confirmOff, setConfirmOff] = useState(false);
  const [removeNode, setRemoveNode] = useState(false);
  /** A node already off and still enrolled: remove it on the server now. */
  const [confirmRemove, setConfirmRemove] = useState(false);
  const setBusy = (b: boolean) => {
    setBusyState(b);
    onBusy(b);
  };

  const isActive = p.id === a.activeId;
  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  const patch: ProfilePatch = {};
  if (form.name.trim() && form.name.trim() !== p.name) patch.name = form.name.trim();
  if (p.server.mode === "remote" && form.url.trim() !== p.server.url) patch.url = form.url.trim();
  if (p.server.mode === "local" && form.listen.trim() !== p.server.listen) patch.listen = form.listen.trim();
  if (form.apiKey) patch.apiKey = form.apiKey;
  if (form.nodeEnabled !== p.node.enabled) patch.nodeEnabled = form.nodeEnabled;
  if (form.nodeKey) patch.nodeKey = form.nodeKey;
  const dirty = Object.keys(patch).length > 0;
  // Main sends a stored key only to its own server: a new one needs its key.
  const newServer = p.server.mode === "remote" && patch.url !== undefined && originOf(patch.url) !== originOf(p.server.url);

  const enrolled = p.node.enrollment;
  const turningOff = patch.nodeEnabled === false;

  const save = async () => {
    setBusy(true);
    setNote(null);
    try {
      await unwrap(api.updateProfile(p.id, patch));
      setForm((f) => f && { ...f, apiKey: "", nodeKey: "" });
      setNote({ text: isActive && (patch.url || patch.apiKey || patch.listen || patch.nodeEnabled !== undefined || patch.nodeKey) ? "Saved. Reconnecting…" : "Saved", error: false });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), error: true });
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setProbe(null);
    setNote(null);
    try {
      const url = p.server.mode === "remote" && form.url.trim() !== p.server.url ? form.url.trim() : undefined;
      setProbe(await unwrap(api.testConnection({ profileId: p.id, url, apiKey: form.apiKey || undefined })));
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), error: true });
    } finally {
      setBusy(false);
    }
  };

  const setApp = (v: { theme?: Theme }) => void api.setAppSettings(v);
  const radio = <T extends string>(name: string, value: T, options: [T, string][], on: (v: T) => void, disabled = false) => (
    <div className={styles.segmented} role="radiogroup" aria-label={name} aria-disabled={disabled || undefined}>
      {options.map(([v, label]) => (
        <label key={v} className={styles.segment} data-checked={v === value || undefined}>
          <input type="radio" name={`${uid}-${name}`} value={v} checked={v === value} disabled={disabled} onChange={() => on(v)} />
          {label}
        </label>
      ))}
    </div>
  );

  const keyHint = keyStoreText(state.keyStore);
  const keyPlace = state.keyStore === "keychain" ? "macOS Keychain" : state.keyStore === "keyring" ? "the system keyring" : "this Mac's key store";
  const host = (u: string) => {
    try {
      return new URL(u).host;
    } catch {
      return u;
    }
  };

  const status = (part: "server" | "node") => (isActive ? partText(part === "server" ? a.server : a.node, part) : "Idle: nothing runs for an inactive profile");
  const runs = a.runs ?? 0;
  const nodeStatus = isActive && a.node === "running" ? `Connected · ${runs} active run${runs === 1 ? "" : "s"}` : status("node");

  return (
    <>
        <div className={styles.body} data-testid="settings">
          {state.profiles.length > 1 && (
            <div className={styles.picker} role="radiogroup" aria-label="Profile">
              {state.profiles.map((x) => (
                <label key={x.id} className={styles.segment} data-checked={x.id === p.id || undefined}>
                  <input type="radio" name={`${uid}-profile`} value={x.id} checked={x.id === p.id} onChange={() => pick(x.id)} />
                  {x.name}
                </label>
              ))}
            </div>
          )}
          <Row label="Profile name">
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} aria-label="Profile name" />
          </Row>

          <section className={styles.section} aria-labelledby={`${uid}-server`}>
            <h3 id={`${uid}-server`} className={styles.heading}>
              Server
            </h3>
            {p.server.mode === "local" ? (
              <>
                <Row label="Mode">Local (this Mac)</Row>
                <Row label="Directory">
                  <code className={styles.path}>{p.server.dir}</code>
                  <Button variant="ghost" onClick={() => void api.revealDir(p.id, "server")}>
                    Reveal
                  </Button>
                </Row>
                <Row label="Listen">
                  <Input value={form.listen} onChange={(e) => set({ listen: e.target.value })} aria-label="Listen address" spellCheck={false} />
                </Row>
              </>
            ) : (
              <>
                <Row label="Mode">Remote</Row>
                <Row label="Server URL">
                  <Input type="url" value={form.url} onChange={(e) => set({ url: e.target.value })} aria-label="Server URL" spellCheck={false} />
                </Row>
                <Row label="API Key">
                  <div className={styles.keyField}>
                    <Input
                      type="password"
                      className={styles.key}
                      value={form.apiKey}
                      onChange={(e) => set({ apiKey: e.target.value })}
                      placeholder={p.server.hasKey ? "A key is stored; type a new one to replace it" : "No key stored"}
                      aria-label="API Key"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={state.keyStore === "unavailable"}
                    />
                    <span className={styles.hint}>{newServer && !form.apiKey ? "A new server needs its own API key" : keyHint}</span>
                  </div>
                </Row>
                <Row label="Connection">
                  <Button onClick={() => void test()} disabled={busy}>
                    Test Connection
                  </Button>
                  {probe && (
                    <span className={styles.probe} data-status={probe.status} role="status">
                      {probeMessage(probe)}
                      {probe.status === "connected" && probe.missing.length > 0 && ` · not on this server: ${probe.missing.join(", ")}`}
                    </span>
                  )}
                </Row>
              </>
            )}
            <Row label="Status">{status("server")}</Row>
          </section>

          <section className={styles.section} aria-labelledby={`${uid}-node`} data-testid="local-node">
            <h3 id={`${uid}-node`} className={styles.heading}>
              Local Node
            </h3>
            {p.server.mode === "remote" ? (
              <div className={styles.switchRow}>
                <div>
                  <div className={styles.switchLabel} id={`${uid}-node-switch`}>
                    Also run a local node on this Mac
                  </div>
                  <p className={styles.hint}>Auto-enrolls with a local Ed25519 key stored in {keyPlace}.</p>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  className={styles.switch}
                  aria-labelledby={`${uid}-node-switch`}
                  checked={form.nodeEnabled}
                  onChange={(e) => set({ nodeEnabled: e.target.checked })}
                />
              </div>
            ) : (
              <Row label="Enabled">
                <label className={styles.toggle}>
                  <input type="checkbox" checked={form.nodeEnabled} onChange={(e) => set({ nodeEnabled: e.target.checked })} />
                  Run a local node on this Mac
                </label>
              </Row>
            )}
            {enrolled && enrolled.name !== enrolled.requested && (
              <div className={styles.notice} role="note">
                <strong>Collision handled safely:</strong> <code>{enrolled.requested}</code> already existed on this server, so this Mac enrolled as{" "}
                <code>{enrolled.name}</code> to prevent context mix.
              </div>
            )}
            {enrolled && (
              <>
                <Row label="Node name">
                  <code className={styles.mono}>{enrolled.name}</code>
                  {enrolled.name !== enrolled.requested && <span className={styles.chip}>auto-suffixed</span>}
                </Row>
                <Row label="Identity">
                  <code className={styles.mono}>
                    {shortKey(enrolled.pubkey)} ({state.keyStore === "keychain" ? "Keychain" : "key store"})
                  </code>
                </Row>
              </>
            )}
            {p.node.enabled && (
              <Row label="Directory">
                <code className={styles.path}>{p.node.dir}</code>
                <Button variant="ghost" onClick={() => void api.revealDir(p.id, "node")}>
                  Reveal
                </Button>
              </Row>
            )}
            {form.nodeEnabled && (p.server.mode === "local" || (p.node.enabled && p.node.hasKey)) && (
              <Row label="Node key">
                <Input
                  type="password"
                  className={styles.key}
                  value={form.nodeKey}
                  onChange={(e) => set({ nodeKey: e.target.value })}
                  placeholder={p.node.enabled && p.node.hasKey ? "A key is stored; type a new one to replace it" : "Optional"}
                  aria-label="Node key"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={state.keyStore === "unavailable"}
                />
              </Row>
            )}
            {p.node.enabled && (
              <Row label="Status">
                <span className={styles.status} data-state={isActive ? a.node : "idle"}>
                  {nodeStatus}
                </span>
              </Row>
            )}
            {!p.node.enabled && enrolled && (
              <Row label="Status">
                <span>
                  Off · stays enrolled on <code className={styles.mono}>{host(enrolled.server)}</code>
                </span>
                <Button variant="ghost" onClick={() => setConfirmRemove(true)}>
                  Remove from server…
                </Button>
              </Row>
            )}
            {p.server.mode === "remote" && (form.nodeEnabled || enrolled) && (
              <p className={styles.hint}>Switching to another Desktop profile pauses this local node (1 active profile in v1).</p>
            )}
          </section>

          <section className={styles.section} aria-labelledby={`${uid}-app`}>
            <h3 id={`${uid}-app`} className={styles.heading}>
              App &amp; Client
            </h3>
            <Row label="Theme">
              {radio<Theme>("Theme", state.app.theme, [["system", "System"], ["dark", "Dark"], ["light", "Light"]], (theme) => setApp({ theme }))}
            </Row>
            <Row label="Portal">
              <Button variant="ghost" onClick={() => void api.openPortal()} disabled={!isActive}>
                Open Portal ↗
              </Button>
            </Row>
            <CliSettings profileId={p.id} onBusy={onBusy} />
          </section>

          <section className={styles.section} aria-labelledby={`${uid}-updates`}>
            <h3 id={`${uid}-updates`} className={styles.heading}>
              Updates
            </h3>
            <UpdateSettings state={updates} channel={state.app.updateChannel} radio={radio} Row={Row} />
          </section>
          {note &&
            (note.error ? (
              <Alert>{note.text}</Alert>
            ) : (
              <p className={styles.saved} role="status">
                {note.text}
              </p>
            ))}
          <footer className={styles.actions}>
            <Button variant="danger" onClick={() => setConfirmDelete(true)}>
              Delete Profile
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (turningOff) {
                  setRemoveNode(false);
                  setConfirmOff(true);
                } else void save();
              }}
              disabled={!dirty || (newServer && p.server.hasKey && !form.apiKey)}
              busy={busy}
            >
              Save
            </Button>
          </footer>
        </div>
      <AlertDialog
        open={confirmOff}
        onOpenChange={setConfirmOff}
        title={
          <>
            Stop local node{enrolled ? <> <code>{enrolled.name}</code></> : null}?
          </>
        }
        description={
          enrolled ? (
            <>
              By default, Desktop drains and stops the local node while keeping it enrolled on <code>{host(enrolled.server)}</code> so bots aren&apos;t orphaned if
              you turn it back on.
            </>
          ) : (
            "Desktop drains and stops the local node: its runs finish first, and it takes no new work."
          )
        }
        confirmLabel="Drain & stop"
        danger={false}
        onConfirm={async () => {
          await unwrap(api.updateProfile(p.id, removeNode ? { ...patch, removeNode: true } : patch));
          setForm((f) => f && { ...f, apiKey: "", nodeKey: "" });
          setNote({ text: removeNode ? "Saved. The node was removed on the server" : "Saved. The local node is draining and stays enrolled", error: false });
        }}
      >
        {enrolled && (
          <label className={styles.toggle}>
            <input type="checkbox" checked={removeNode} onChange={(e) => setRemoveNode(e.target.checked)} />
            <span>
              Also remove <code>{enrolled.name}</code> from the server and revoke its key
            </span>
          </label>
        )}
      </AlertDialog>
      {enrolled && (
        <AlertDialog
          open={confirmRemove}
          onOpenChange={setConfirmRemove}
          title={
            <>
              Remove <code>{enrolled.name}</code> from {host(enrolled.server)}?
            </>
          }
          description="Its key is revoked on the server and forgotten on this Mac. Turning the local node on again enrolls a new node."
          confirmLabel="Remove from server"
          onConfirm={async () => {
            await unwrap(api.updateProfile(p.id, { nodeEnabled: false, removeNode: true }));
            setNote({ text: "The node was removed on the server", error: false });
          }}
        />
      )}
      <AlertDialog
        open={confirmDelete}
        onOpenChange={(o) => {
          setConfirmDelete(o);
          if (!o) setRemoveNode(false);
        }}
        title={`Delete ${p.name}?`}
        description={
          (isActive
            ? "This disconnects from its server and forgets its keys. Its folders on this Mac stay."
            : "This forgets the profile and its keys. Its folders on this Mac stay.") +
          (enrolled ? ` Its local node ${enrolled.name} is drained and stays on ${host(enrolled.server)} (its bots wait for it) unless you remove it.` : "")
        }
        confirmLabel="Delete Profile"
        onConfirm={async () => {
          await unwrap(api.deleteProfile(p.id, enrolled && removeNode ? { removeNode: true } : undefined));
          onDeleted();
        }}
      >
        {enrolled ? (
          <label className={styles.toggle}>
            <input type="checkbox" checked={removeNode} onChange={(e) => setRemoveNode(e.target.checked)} />
            <span>
              Also remove <code>{enrolled.name}</code> from the server and revoke its key
            </span>
          </label>
        ) : undefined}
      </AlertDialog>
    </>
  );
}
