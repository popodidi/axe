/**
 * Bundled `axe.blob` preset (`canvas.component.v1`, Tier 1, read-only per D5).
 *
 * Subscribes to `blob.meta` through `host.hub.subscribe` and streams bytes
 * through Main's `axe-blob://blob/<sha256>` protocol. Supports image fit/actual
 * toggle, text/markdown/json preview, and explicit external/download handoff.
 */
import { useEffect, useState } from "react";
import type { BlobMetaSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./blob-preset.module.css";

const TEXT_PREVIEW_BYTES = 1024 * 1024;

function formatBytes(n?: number): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function previewKind(contentType = "", name = ""): "image" | "text" | "download" {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  const ext = (name.match(/\.([a-z0-9]{1,10})$/i)?.[1] || "").toLowerCase();
  if (ct.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "image";
  if (
    ct.startsWith("text/") ||
    ["application/json", "application/x-ndjson", "application/xml"].includes(ct) ||
    ["md", "txt", "log", "json", "csv", "tsv", "yaml", "yml", "toml", "diff", "patch"].includes(ext)
  ) {
    return "text";
  }
  return "download";
}

export function BlobPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const sha256 = String(pane.bindings.sha256 ?? "").toLowerCase();
  const boundName = typeof pane.bindings.name === "string" ? pane.bindings.name : undefined;
  const fitMode = pane.config.fitMode === "actual" ? "actual" : "fit";

  const [snap, setSnap] = useState<BlobMetaSnapshot | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);

  useEffect(() => {
    if (!sha256) return;
    return host.hub.subscribe({ kind: "blob.meta", sha256 }, (s) => setSnap(s));
  }, [host, sha256]);

  const meta = snap?.meta ?? null;
  const displayName = meta?.name || boundName || `${sha256.slice(0, 12)}`;
  const kind = previewKind(meta?.content_type, displayName);
  const blobSrc = api.blobUrl(sha256);

  useEffect(() => {
    if (!snap || snap.status === "loading" || snap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(displayName);
    } else if (snap.status === "error") {
      host.setReadiness("error", snap.error ?? "Failed to load blob");
      host.setTitle(displayName, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      host.setTitle(displayName, meta?.size !== undefined ? { text: formatBytes(meta.size), tone: "neutral" } : undefined);
    }
  }, [host, snap, displayName, meta?.size]);

  // Stream text previews from Main's `axe-blob://` protocol (no server bypass).
  useEffect(() => {
    if (kind !== "text" || !snap || snap.status !== "ready") return;
    if ((meta?.size ?? 0) > TEXT_PREVIEW_BYTES) return;
    let live = true;
    fetch(blobSrc)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((t) => {
        if (live) {
          setTextContent(t);
          setTextError(null);
        }
      })
      .catch((e) => {
        if (live) setTextError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [kind, snap, meta?.size, blobSrc]);

  const setFitMode = (mode: "fit" | "actual") => {
    workspace.getState().configurePane(pane.paneId, {
      mode: "patch",
      config: { fitMode: mode },
    });
  };

  if (!snap || snap.status === "loading" || snap.status === "idle") {
    return <div className={styles.stateBox}>Loading blob {sha256.slice(0, 12)}…</div>;
  }
  if (snap.status === "error" || !meta) {
    return (
      <div className={styles.stateBox} role="alert">
        Unable to open blob {sha256.slice(0, 12)}: {snap.error ?? "Not found"}
      </div>
    );
  }

  return (
    <div className={styles.root} data-testid={`blob-preset-${pane.paneId}`}>
      <div className={styles.toolbar}>
        <dl className={styles.facts} aria-label="Blob details">
          <div className={styles.fact}>
            <dt>SHA-256</dt>
            <dd className={styles.mono}>{sha256.slice(0, 12)}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Type</dt>
            <dd>{meta.content_type || "application/octet-stream"}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Size</dt>
            <dd>{formatBytes(meta.size)}</dd>
          </div>
        </dl>
        <div className={styles.controls}>
          {kind === "image" && (
            <>
              <button type="button" className={styles.btn} aria-pressed={fitMode === "fit"} onClick={() => setFitMode("fit")}>
                Fit
              </button>
              <button type="button" className={styles.btn} aria-pressed={fitMode === "actual"} onClick={() => setFitMode("actual")}>
                Actual
              </button>
            </>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={() => {
              if (links) void links.openLink(`blob:${sha256}`, { explicitExternal: true, download: true });
              else void api.openPortal(`blob:${sha256}`);
            }}
          >
            Open / Download ↗
          </button>
        </div>
      </div>

      <div className={styles.stage}>
        {kind === "image" ? (
          <img
            src={blobSrc}
            alt={displayName}
            className={fitMode === "fit" ? styles.imgFit : styles.imgActual}
          />
        ) : kind === "text" ? (
          textError ? (
            <div className={styles.stateBox}>Preview unavailable: {textError}</div>
          ) : textContent !== null ? (
            <pre className={styles.textPreview}>{textContent}</pre>
          ) : (
            <div className={styles.stateBox}>Loading preview…</div>
          )
        ) : (
          <div className={styles.stateBox}>Binary file ({formatBytes(meta.size)}). Use Open / Download to view externally.</div>
        )}
      </div>
    </div>
  );
}
