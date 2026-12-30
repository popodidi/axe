/**
 * This Mac's own node, as the app runs it for a profile (Settings → Nodes):
 * the switch that turns it on and off, how it is, its key and its folder.
 *
 * On a remote server it enrolls with an Ed25519 key of its own: it may
 * get another name there (`-2` when the host's was taken). Turning it off asks first: it
 * is drained and stopped, and stays enrolled unless "Also remove" is checked.
 */
import { openRuns } from "@axe-os/client-core/node-manage";
import type { NodeDetail } from "@axe-os/api-types";
import { AlertDialog, Button, Input, Panel, PanelHead, useToast } from "@axe-os/ui";
import { useState, type ReactNode } from "react";
import { shortKey, type PartStatus, type ProfilePatch, type ProfilesState, type ProfileView } from "../../shared/profiles";
import { unwrap, useAxe } from "../api";
import { count } from "./settings-page";
import { Row, SwitchRow } from "./settings-parts";
import styles from "./settings-dialog.module.css";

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

export const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

const ABOUT = "local node";

export type LocalNode = {
  on: boolean;
  /** Why the switch is off: a change of it is under way. */
  busy: boolean;
  /** How the app's own node is, in words. */
  status: string;
  /** For the colour of the words. */
  state: string;
  /** Why it is not connected. */
  error: string | null;
  toggle: (on: boolean) => void;
  /** Takes it off the server: turns it off first when it is on. Null: the app enrolled none. */
  remove: (() => void) | null;
  dialogs: ReactNode;
};

/** `detail`: what the server says of it, when it is known there. */
export function useLocalNode(p: ProfileView, state: ProfilesState, detail: NodeDetail | undefined): LocalNode {
  const api = useAxe();
  const toast = useToast();
  const a = state.activation;
  const active = p.id === a.activeId;
  const enrolled = p.node.enrollment;
  const [busy, setBusy] = useState(false);
  const [off, setOff] = useState(false);
  const [also, setAlso] = useState(false);
  const [removing, setRemoving] = useState(false);
  const update = (patch: ProfilePatch) => unwrap(api.updateProfile(p.id, patch));
  const turnOn = async () => {
    setBusy(true);
    try {
      await update({ nodeEnabled: true });
      toast.success(active ? "Starting this Mac's node" : "This Mac's node is on", active ? "The app reconnects for a moment." : `It starts with ${p.name}.`, ABOUT);
    } catch (e) {
      toast.error("This Mac's node was not turned on", e instanceof Error ? e.message : String(e), ABOUT);
    } finally {
      setBusy(false);
    }
  };
  const runs = a.runs ?? 0;
  // A running node with a reason is still trying to reach its server.
  const waits = active && a.node === "running" && !!a.nodeError;
  const status = !p.node.enabled ? "Off" : !active ? "Idle: nothing runs for an inactive profile" : a.node === "running" ? (waits ? "Not connected" : `Connected · ${count(runs, "active run")}`) : partText(a.node, "node");
  // What ends with it, as far as the server tells.
  const stops = detail && [
    ...(openRuns(detail) > 0 ? [`Its ${count(openRuns(detail), "run")} finish first.`] : []),
    ...(detail.services.length > 0 ? [`${detail.services.length === 1 ? "Its service" : "Its services"} ${detail.services.join(", ")} ${detail.services.length === 1 ? "stops" : "stop"}.`] : []),
    ...(detail.bots.length > 0 ? [`${detail.bots.join(", ")} ${detail.bots.length === 1 ? "waits" : "wait"} until it is back, unless another node takes over.`] : []),
  ].join(" ");
  const dialogs = (
    <>
      <AlertDialog
        data-command="node.manage"
        open={off}
        onOpenChange={setOff}
        title={
          <>
            Stop local node{enrolled ? <> <code>{enrolled.name}</code></> : null}?
          </>
        }
        description={
          <>
            {enrolled ? (
              <>
                By default, Desktop drains and stops the local node while keeping it enrolled on <code>{hostOf(enrolled.server)}</code> so bots aren&apos;t orphaned if you turn
                it back on.
              </>
            ) : (
              "Desktop drains and stops the local node: its runs finish first, and it takes no new work."
            )}
            {stops && ` ${stops}`}
          </>
        }
        confirmLabel="Drain & stop"
        danger={false}
        onConfirm={async () => {
          await update({ nodeEnabled: false, ...(also ? { removeNode: true } : {}) });
          toast.success(also ? "This Mac's node was removed from the server" : "This Mac's node is off", also || !enrolled ? undefined : "What runs on it finishes first. It stays enrolled.", ABOUT);
        }}
      >
        {enrolled && (
          <label className={styles.toggle}>
            <input data-command="node.manage" type="checkbox" checked={also} onChange={(e) => setAlso(e.target.checked)} />
            <span>
              Also remove <code>{enrolled.name}</code> from the server and revoke its key
            </span>
          </label>
        )}
      </AlertDialog>
      {enrolled && (
        <AlertDialog
          data-command="node.manage"
          open={removing}
          onOpenChange={setRemoving}
          title={
            <>
              Remove <code>{enrolled.name}</code> from {hostOf(enrolled.server)}?
            </>
          }
          description="Its key is revoked on the server and forgotten on this Mac. Turning the local node on again enrolls a new node."
          confirmLabel="Remove from server"
          onConfirm={async () => {
            await update({ nodeEnabled: false, removeNode: true });
            toast.success("This Mac's node was removed from the server", undefined, ABOUT);
          }}
        />
      )}
    </>
  );
  const askOff = (remove: boolean) => {
    setAlso(remove);
    setOff(true);
  };
  return {
    on: p.node.enabled,
    busy,
    status,
    state: !p.node.enabled || !active ? "idle" : waits ? "waiting" : a.node,
    error: active && p.node.enabled && (a.node === "failed" || a.node === "running") ? (a.nodeError ?? null) : null,
    toggle: (on) => (on ? void turnOn() : askOff(false)),
    remove: enrolled ? () => (p.node.enabled ? askOff(true) : setRemoving(true)) : null,
    dialogs,
  };
}

/** What only this Mac's node shows on its page: the switch, how it runs here, its key and its folder. */
export function LocalNodePanel({ p, state, local, onHeld }: { p: ProfileView; state: ProfilesState; local: LocalNode; /** A key is typed: leaving would lose it. */ onHeld: (held: boolean) => void }) {
  const api = useAxe();
  const toast = useToast();
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const enrolled = p.node.enrollment;
  const remote = p.server.mode === "remote";
  const keyPlace = state.keyStore === "keychain" ? "macOS Keychain" : state.keyStore === "keyring" ? "the system keyring" : "this Mac's key store";
  const hasKey = p.node.enabled && p.node.hasKey;
  const type = (v: string) => {
    setKey(v);
    onHeld(v !== "");
  };
  const save = async () => {
    if (!key || saving) return;
    setSaving(true);
    try {
      await unwrap(api.updateProfile(p.id, { nodeKey: key }));
      type("");
      toast.success("The node key is saved", p.id === state.activation.activeId ? "The app reconnects for a moment." : undefined, ABOUT);
    } catch (e) {
      toast.error("The node key was not saved", e instanceof Error ? e.message : String(e), ABOUT);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Panel aria-label="On this Mac" data-testid="local-node">
      <PanelHead label="On this Mac" />
      <SwitchRow
        data-command="node.manage"
        label={remote ? "Also run a local node on this Mac" : "Run a local node on this Mac"}
        hint={remote ? `Auto-enrolls with a local Ed25519 key stored in ${keyPlace}.` : "It runs this server's work on this Mac."}
        checked={local.on}
        disabled={local.busy}
        onChange={local.toggle}
      />
      {enrolled && enrolled.name !== enrolled.requested && (
        <div className={styles.notice} role="note">
          <strong>Collision handled safely:</strong> <code>{enrolled.requested}</code> already existed on this server, so this Mac enrolled as <code>{enrolled.name}</code> to
          prevent context mix.
        </div>
      )}
      {(p.node.enabled || enrolled) && (
        <Row label="Status">
          {p.node.enabled ? (
            <span className={styles.statusStack}>
              <span className={styles.status} data-state={local.state}>
                {local.status}
              </span>
              {local.error && (
                <span className={`${styles.statusMeta} ${styles.reason}`} data-testid="node-error">
                  {local.error}
                </span>
              )}
            </span>
          ) : (
            <span>
              Off · stays enrolled on <code className={styles.mono}>{hostOf(enrolled!.server)}</code>
            </span>
          )}
          {!p.node.enabled && local.remove && (
            <Button data-command="node.manage" variant="ghost" onClick={local.remove}>
              Remove from server…
            </Button>
          )}
        </Row>
      )}
      {enrolled && (
        <>
          <Row label="Node name">
            <code className={styles.mono}>{enrolled.name}</code>
            {enrolled.name !== enrolled.requested && <span className={styles.chip}>auto-suffixed</span>}
          </Row>
          <Row label="Key">
            <code className={styles.mono} title={enrolled.pubkey}>
              {shortKey(enrolled.pubkey)} ({state.keyStore === "keychain" ? "Keychain" : "key store"})
            </code>
          </Row>
        </>
      )}
      {(p.server.mode === "local" || hasKey) && (
        <Row label="Node key" hint={hasKey ? undefined : "Only for a server that asks for one."}>
          <form
            data-command="node.manage"
            data-sealed-form=""
            className={styles.keyForm}
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <Input
              data-command="node.manage"
              type="password"
              className={`${styles.input} ${styles.key}`}
              value={key}
              onChange={(e) => type(e.target.value)}
              placeholder={hasKey ? "A key is stored; type a new one to replace it" : "Optional"}
              aria-label="Node key"
              autoComplete="off"
              spellCheck={false}
              disabled={state.keyStore === "unavailable"}
            />
            <Button data-control="node-key-save" type="submit" disabled={!key} busy={saving}>
              Save
            </Button>
          </form>
        </Row>
      )}
      {p.node.enabled && (
        <Row label="Folder" wide>
          <code className={styles.path} title={p.node.dir}>
            {p.node.dir}
          </code>
          <Button data-command="app.leave" variant="ghost" onClick={() => void api.revealDir(p.id, "node")}>
            Reveal
          </Button>
        </Row>
      )}
      {remote && (p.node.enabled || enrolled) && <p className={styles.hint}>Switching to another Desktop profile pauses this local node (1 active profile in v1).</p>}
    </Panel>
  );
}
