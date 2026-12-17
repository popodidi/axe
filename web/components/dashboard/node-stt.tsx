"use client";
// A node's Speech-to-text section in its Overview (store doc
// harvis/docs/decisions/axe-stt-model-choice.md §3.2): only the models the
// node reported, the one in use, download progress, and the portal's one
// scoped write for it — pick a model (it downloads on pick), cancel a
// download, remove an unused one (`/api/nodes/<name>/stt*` in
// crates/axe-server/src/server/nodes_api.rs, allowed by `portal_write`).
import { useEffect, useState } from "react";
import { errorText, portalWrite } from "../../lib/portal-write";
import { downloading, inUse, needsInstall, percent, pickBody, removable, sizeText, sttOf, type SttModel } from "../../lib/stt";
import type { NodeView } from "../../lib/nodes";
import { Button, Tag, useToast } from "../ui";
import { PaneSection } from "./side-pane";
import styles from "./node-stt.module.css";

/** How often the node is read again while a model downloads. */
export const PROGRESS_MS = 1000;

export function NodeStt({ base, node, title, onChanged }: { base: string; node: NodeView; title: string; onChanged: () => void }) {
  const stt = sttOf(node);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const live = downloading(stt);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(onChanged, PROGRESS_MS);
    return () => clearInterval(t);
  }, [live, onChanged]);
  if (!stt) return null;
  const path = `/api/nodes/${encodeURIComponent(node.name)}/stt`;
  const removed = node.state === "removed";
  const run = async (key: string, f: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    setError("");
    try {
      await f();
      if (done) toast.success(done);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      onChanged();
    }
  };
  const pick = (m: SttModel) =>
    run(`pick:${m.id}`, async () => {
      await portalWrite(base, "PATCH", path, pickBody(stt, m.id));
      if (needsInstall(stt, m.id)) await portalWrite(base, "POST", `${path}/install`, { model: m.id });
    });
  const cancel = (m: SttModel) => run(`cancel:${m.id}`, () => portalWrite(base, "POST", `${path}/cancel`, { model: m.id }));
  const remove = (m: SttModel) =>
    run(`rm:${m.id}`, () => portalWrite(base, "DELETE", `${path}/${encodeURIComponent(m.id)}`), `Removed ${m.label || m.id} from ${title}.`);
  return (
    <PaneSection title="Speech-to-text" label="Speech-to-text" note={`Voice messages to bots on ${title} are transcribed here, on the node.`}>
      <p className={styles.inUse}>
        <span className={styles.muted}>In use</span> <span data-testid="stt-in-use">{inUse(stt)}</span>
      </p>
      {!stt.reported || stt.models.length === 0 ? (
        <p className={styles.muted}>{title} has not reported its speech models yet; they show once it connects.</p>
      ) : (
        <div className={styles.models} role="radiogroup" aria-label="Speech model">
          {stt.models.map((m) => {
            const active = m.id === stt.active;
            const pct = percent(m);
            return (
              <div key={m.id} className={styles.model} data-model={m.id} data-active={active || undefined}>
                <label className={styles.pick}>
                  <input
                    type="radio"
                    name={`stt-${node.name}`}
                    value={m.id}
                    checked={active}
                    disabled={removed || busy !== null}
                    onChange={() => void pick(m)}
                  />
                  <span className={styles.text}>
                    <span className={styles.name}>
                      {m.label || m.id}
                      {m.id === stt.default && <Tag>Default</Tag>}
                      {m.accelerator && m.accelerator !== "cpu" && <Tag>{m.accelerator}</Tag>}
                    </span>
                    {m.blurb && <span className={styles.blurb}>{m.blurb}</span>}
                  </span>
                </label>
                <span className={styles.size}>{sizeText(m.size_bytes)}</span>
                <span className={styles.state}>
                  {m.status === "downloading" ? (
                    <>
                      <progress
                        className={styles.progress}
                        max={100}
                        value={pct ?? undefined}
                        aria-label={`Downloading ${m.label || m.id}`}
                      />
                      <span className={styles.pct}>{pct === null ? "…" : `${pct}%`}</span>
                      <Button variant="ghost" busy={busy === `cancel:${m.id}`} disabled={busy !== null} onClick={() => void cancel(m)}>
                        Cancel
                      </Button>
                    </>
                  ) : m.status === "installed" ? (
                    removable(stt, m) ? (
                      <Button variant="ghost" busy={busy === `rm:${m.id}`} disabled={busy !== null} onClick={() => void remove(m)}>
                        Remove
                      </Button>
                    ) : (
                      <span className={styles.muted}>Installed</span>
                    )
                  ) : m.status === "error" ? (
                    <span className={styles.failed} title={m.error}>
                      Download failed
                    </span>
                  ) : (
                    <span className={styles.muted}>Downloads when picked</span>
                  )}
                </span>
                {m.status === "error" && m.error && <span className={styles.why}>{m.error}</span>}
              </div>
            );
          })}
        </div>
      )}
      {error && (
        <p className={styles.failed} role="alert">
          {error}
        </p>
      )}
    </PaneSection>
  );
}
