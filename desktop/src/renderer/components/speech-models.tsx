/**
 * Speech-to-text model pickers (store doc
 * harvis/docs/decisions/axe-stt-model-choice.md §3.1), each showing only the
 * models its machine reported:
 *
 * - `ModelList`: a borderless list, one row per model: a radio (the one in
 *   use), the name and its tradeoff, the download size (tabular), and an
 *   inline action: Download (progress bar and Cancel while it runs),
 *   Remove for an installed model not in use, Retry after a failure.
 * - `VoiceModels` (Settings → Voice): this Mac's models for voice input,
 *   downloaded on pick with the bundled `axe stt … --local`.
 * - `NodeModels` (Settings → Profile → Speech-to-Text): a node's model on
 *   the server (`/api/nodes/<name>/stt*`); picking one the node lacks
 *   downloads it there.
 */
import { Alert, Button, Panel, PanelHead, Select } from "@axe-os/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { megabytes, percent, type SttModel, type SttView } from "../../shared/stt";
import { unwrap, useAxe } from "../api";
import { LOCAL_STT_KEY, nodeSttKey, useLocalStt, useNodeStt } from "../stt";
import { Row } from "./settings-parts";
import styles from "./speech-models.module.css";
import settings from "./settings-dialog.module.css";

export type ModelActions = {
  /** Picks a model (radio). */
  onUse(id: string): void;
  onDownload(id: string): void;
  onCancel(id: string): void;
  onRemove(id: string): void;
};

/** One model's download progress: a monochrome bar and the percent. */
export function Progress({ model }: { model: SttModel }) {
  const p = percent(model);
  return (
    <span className={styles.progress}>
      <progress className={styles.track} aria-label={`Downloading ${model.label}`} max={100} value={p} />
      <span className={styles.num}>{p}%</span>
    </span>
  );
}

export function ModelList({
  view,
  current,
  pickUninstalled,
  busy,
  label,
  actions,
}: {
  view: SttView;
  /** The model in use (the checked radio). */
  current: string;
  /** Whether picking a model not installed is allowed (a node then downloads it). */
  pickUninstalled: boolean;
  busy: boolean;
  label: string;
  actions: ModelActions;
}) {
  const name = useId();
  return (
    <ul className={styles.list} role="radiogroup" aria-label={label}>
      {view.models.map((m) => {
        const installed = m.status === "installed";
        const canPick = !busy && (installed || pickUninstalled) && m.status !== "downloading";
        return (
          <li key={m.id} className={styles.model} data-status={m.status} data-current={m.id === current || undefined}>
            <label className={styles.pick}>
              <input
                type="radio"
                name={name}
                value={m.id}
                checked={m.id === current}
                disabled={!canPick && m.id !== current}
                onChange={() => actions.onUse(m.id)}
                aria-describedby={`${name}-${m.id}`}
              />
              <span className={styles.text}>
                <span className={styles.name}>
                  {m.label}
                  {m.id === view.default && <span className={styles.badge}>default</span>}
                  {m.id === current && <span className={styles.badge}>in use</span>}
                </span>
                <span className={styles.blurb} id={`${name}-${m.id}`}>
                  {m.status === "error" ? <span className={styles.error}>{m.error ?? "The download failed"}</span> : m.blurb}
                </span>
              </span>
            </label>
            <span className={styles.size} title={installed ? "On disk" : "Download size"}>
              {installed ? "Installed" : megabytes(m.sizeBytes)}
            </span>
            <span className={styles.action}>
              {m.status === "downloading" ? (
                <>
                  <Progress model={m} />
                  <Button variant="ghost" onClick={() => actions.onCancel(m.id)} aria-label={`Cancel downloading ${m.label}`}>
                    Cancel
                  </Button>
                </>
              ) : installed ? (
                m.id !== current && (
                  <Button variant="ghost" onClick={() => actions.onRemove(m.id)} disabled={busy} aria-label={`Remove ${m.label}`}>
                    Remove
                  </Button>
                )
              ) : (
                <Button onClick={() => actions.onDownload(m.id)} disabled={busy} aria-label={`${m.status === "error" ? "Retry" : "Download"} ${m.label}`}>
                  {m.status === "error" ? "Retry" : "Download"}
                </Button>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Settings → Voice: this Mac's models for voice input. */
export function VoiceModels() {
  const api = useAxe();
  const qc = useQueryClient();
  const q = useLocalStt();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: LOCAL_STT_KEY });
    }
  };
  if (q.isError) return <Alert>{message(q.error)}</Alert>;
  const v = q.data;
  if (!v) return <p className={settings.hint}>Loading…</p>;
  const auto = v.follows ? `the model of ${v.follows}, this Mac's node` : "the default";
  return (
    <Panel aria-label="Speech model">
      <PanelHead label="Speech model" meta="This Mac" />
      <p className={settings.hint}>
        Voice input transcribes on this Mac with this model; nothing is sent. A model downloads only when you pick it, into the cache a node on this Mac
        shares.
      </p>
      {error && <Alert>{error}</Alert>}
      <ModelList
        view={v}
        current={v.voiceModel}
        pickUninstalled={false}
        busy={busy}
        label="Speech model on this Mac"
        actions={{
          onUse: (id) => void run(() => unwrap(api.setAppSettings({ sttModel: id }))),
          onDownload: (id) => void run(() => unwrap(api.installLocalStt(id))),
          onCancel: (id) => void run(() => unwrap(api.cancelLocalStt(id))),
          onRemove: (id) => void run(() => unwrap(api.removeLocalStt(id))),
        }}
      />
      <Row label="Automatic" hint={v.setting === null ? `In use: ${auto}` : `Use ${auto} instead of a fixed pick`}>
        <Button variant="ghost" disabled={busy || v.setting === null} onClick={() => void run(() => unwrap(api.setAppSettings({ sttModel: null })))}>
          {v.setting === null ? "Automatic" : "Use automatic"}
        </Button>
      </Row>
    </Panel>
  );
}

/** Settings → Profile → Speech-to-Text: a node's model on the active profile's server. */
export function NodeModels({ active, preferred }: { active: boolean; preferred?: string }) {
  const api = useAxe();
  const qc = useQueryClient();
  const [picked, setPicked] = useState<string | null>(null);
  const [nodes, setNodes] = useState<{ name: string; connected: boolean }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void api.listNodes().then((r) => {
      if (!live) return;
      setNodes(r.ok ? r.value : []);
      if (!r.ok) setError(r.error);
    });
    return () => {
      live = false;
    };
  }, [api, active]);
  const node = picked ?? (nodes?.find((n) => n.name === preferred)?.name || nodes?.[0]?.name) ?? null;
  const q = useNodeStt(active ? node : null);
  if (!active) return <p className={settings.hint}>A node&apos;s speech model is set on its server: switch to this profile to change it.</p>;
  if (!nodes) return <p className={settings.hint}>Loading…</p>;
  if (!nodes.length) return error ? <Alert>{error}</Alert> : <p className={settings.hint}>No nodes on this server yet.</p>;
  const connected = nodes.find((n) => n.name === node)?.connected ?? false;
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      if (node) void qc.invalidateQueries({ queryKey: nodeSttKey(node) });
    }
  };
  const v = q.data;
  return (
    <Panel aria-label="Node speech model">
      <PanelHead label="Voice messages" meta={connected ? "Connected" : "Not connected"} />
      <Row label="Node" hint="Its bots' voice messages are transcribed on it with this model.">
        {nodes.length > 1 ? (
          <Select ariaLabel="Node" value={node ?? ""} options={nodes.map((n) => ({ value: n.name, label: n.name }))} onChange={setPicked} />
        ) : (
          <code className={settings.mono}>{node}</code>
        )}
      </Row>
      {error && <Alert>{error}</Alert>}
      {q.isError && <Alert>{message(q.error)}</Alert>}
      {v && node && (
        <>
          <ModelList
            view={v}
            current={v.active}
            pickUninstalled
            busy={busy}
            label={`Speech model on ${node}`}
            actions={{
              onUse: (id) => void run(() => unwrap(api.setNodeStt(node, id === v.default && v.configured === null ? null : id))),
              onDownload: (id) => void run(() => unwrap(api.installNodeStt(node, id))),
              onCancel: (id) => void run(() => unwrap(api.cancelNodeStt(node, id))),
              onRemove: (id) => void run(() => unwrap(api.removeNodeStt(node, id))),
            }}
          />
          {v.configured !== null && (
            <Row label="Default" hint={`Back to ${v.models.find((m) => m.id === v.default)?.label ?? v.default}, the built-in model`}>
              <Button variant="ghost" disabled={busy} onClick={() => void run(() => unwrap(api.setNodeStt(node, null)))}>
                Use default
              </Button>
            </Row>
          )}
        </>
      )}
    </Panel>
  );
}
