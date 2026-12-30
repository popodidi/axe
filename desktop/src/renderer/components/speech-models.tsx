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
import { useId, useState } from "react";
import { automaticModel, megabytes, modelFor, modelLabel, PARAKEET, percent, type SttModel, type SttView } from "../../shared/stt";
import { unwrap, useAxe } from "../api";
import { useHubNodes } from "../hub-client";
import { pickVoiceModel, refreshLocalStt, useLocalStt, useNodeStt } from "../stt";
import { useVoicePrefs } from "../voice-prefs";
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
              <input data-command="voice.model"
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
                  <Button data-command="voice.download" variant="ghost" onClick={() => actions.onCancel(m.id)} aria-label={`Cancel downloading ${m.label}`}>
                    Cancel
                  </Button>
                </>
              ) : installed ? (
                m.id !== current && (
                  <Button data-command="voice.remove" variant="ghost" onClick={() => actions.onRemove(m.id)} disabled={busy} aria-label={`Remove ${m.label}`}>
                    Remove
                  </Button>
                )
              ) : (
                <Button data-command="voice.download" onClick={() => actions.onDownload(m.id)} disabled={busy} aria-label={`${m.status === "error" ? "Retry" : "Download"} ${m.label}`}>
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

/** What Parakeet's licence (CC BY 4.0) asks to show. */
function ParakeetCredit() {
  const api = useAxe();
  const link = (label: string, url: string) => (
    <a data-command="link.open" href={url} onClick={(e) => (e.preventDefault(), void api.openExternal(url))}>
      {label}
    </a>
  );
  return (
    <p className={settings.hint}>
      Parakeet v2 is {link("Parakeet TDT 0.6B v2", "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2")} by NVIDIA, converted to Core ML by{" "}
      {link("Fluid Inference", "https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v2-coreml")}, under{" "}
      {link("CC BY 4.0", "https://creativecommons.org/licenses/by/4.0/")}.
    </p>
  );
}

/** Settings → Voice: this Mac's models for voice input. */
export function VoiceModels() {
  const api = useAxe();
  const q = useLocalStt();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { language } = useVoicePrefs();
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      void refreshLocalStt(api);
    }
  };
  if (q.isError) return <Alert>{message(q.error)}</Alert>;
  const v = q.data;
  if (!v) return <p className={settings.hint}>Loading…</p>;
  const auto = modelLabel(v, automaticModel(v));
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
        current={modelFor(v, language)}
        pickUninstalled={false}
        busy={busy}
        label="Speech model on this Mac"
        actions={{
          onUse: (id) => void run(() => pickVoiceModel(api, v, id)),
          onDownload: (id) => void run(() => unwrap(api.installLocalStt(id))),
          onCancel: (id) => void run(() => unwrap(api.cancelLocalStt(id))),
          onRemove: (id) => void run(() => unwrap(api.removeLocalStt(id))),
        }}
      />
      <Row label="Automatic" hint={v.setting === null ? `In use: ${auto}` : `Use ${auto} instead of a fixed pick`}>
        <Button data-command="voice.model" variant="ghost" disabled={busy || v.setting === null} onClick={() => void run(() => unwrap(api.setAppSettings({ sttModel: null })))}>
          {v.setting === null ? "Automatic" : "Use automatic"}
        </Button>
      </Row>
      {v.models.some((m) => m.id === PARAKEET) && <ParakeetCredit />}
    </Panel>
  );
}

/** Settings → Profile → Speech-to-Text: a node's model on the active profile's server. */
export function NodeModels({ active, preferred }: { active: boolean; preferred?: string }) {
  const api = useAxe();
  const [picked, setPicked] = useState<string | null>(null);
  const nodesView = useHubNodes(active);
  const nodes = nodesView.data ?? null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const node = picked ?? (nodes?.find((n) => n.name === preferred)?.name || nodes?.[0]?.name) ?? null;
  const q = useNodeStt(active ? node : null);
  if (!active) return <p className={settings.hint}>A node&apos;s speech model is set on its server: switch to this profile to change it.</p>;
  if (!nodes && !nodesView.isError) return <p className={settings.hint}>Loading…</p>;
  if (!nodes?.length) return nodesView.isError ? <Alert>{message(nodesView.error)}</Alert> : error ? <Alert>{error}</Alert> : <p className={settings.hint}>No nodes on this server yet.</p>;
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
    }
  };
  const v = q.data;
  return (
    <Panel aria-label="Node speech model">
      <PanelHead label="Voice messages" meta={connected ? "Connected" : "Not connected"} />
      <Row label="Node" hint="Its bots' voice messages are transcribed on it with this model.">
        {nodes.length > 1 ? (
          <Select data-command="node.speech" ariaLabel="Node" value={node ?? ""} options={nodes.map((n) => ({ value: n.name, label: n.name }))} onChange={setPicked} />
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
              onUse: (id) => void run(() => unwrap(api.hubAction({ type: "setNodeStt", node, model: id === v.default && v.configured === null ? null : id }))),
              onDownload: (id) => void run(() => unwrap(api.hubAction({ type: "installNodeStt", node, model: id }))),
              onCancel: (id) => void run(() => unwrap(api.hubAction({ type: "cancelNodeStt", node, model: id }))),
              onRemove: (id) => void run(() => unwrap(api.hubAction({ type: "removeNodeStt", node, model: id }))),
            }}
          />
          {v.configured !== null && (
            <Row label="Default" hint={`Back to ${v.models.find((m) => m.id === v.default)?.label ?? v.default}, the built-in model`}>
              <Button data-command="node.speech" variant="ghost" disabled={busy} onClick={() => void run(() => unwrap(api.hubAction({ type: "setNodeStt", node, model: null })))}>
                Use default
              </Button>
            </Row>
          )}
        </>
      )}
    </Panel>
  );
}
