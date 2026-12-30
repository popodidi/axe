/**
 * Bundled `axe.blob` preset (`canvas.widget.v1`, Tier 1, read-only per D5).
 *
 * Directly reuses shared store-viewer primitives from `@axe-os/ui`
 * (`StoreFacts`, `previewKind`, `formatBytes`, `TEXT_PREVIEW_BYTES`, `Alert`,
 * `Skeleton`). Subscribes to `blob.meta` through `host.hub.subscribe` and
 * streams bytes through Main's `axe-blob://blob/<sha256>` protocol; text and
 * HTML come as text over IPC (`blobText`). HTML renders as on the web, in a
 * sandboxed frame.
 */
import { useEffect, useState } from "react";
import { Alert, Button, embedKind, formatBytes, HtmlFrame, previewKind, Skeleton, StoreFacts, TEXT_PREVIEW_BYTES, type HtmlFind } from "@axe-os/ui";
import type { BlobMetaSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { unwrap, useAxe } from "../../api";
import { useFindSource, usePageFind } from "../../find/find";
import { useWorkspaceStore } from "../../workspace-store";
import { BlobMedia } from "../blob-media";
import { useLinkDispatch } from "../link-context";
import { useHtmlFrameHost } from "../html-host";
import styles from "./blob-preset.module.css";

export function BlobPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const htmlHost = useHtmlFrameHost();
  const sha256 = String(pane.bindings.sha256 ?? "").toLowerCase();
  const boundName = typeof pane.bindings.name === "string" ? pane.bindings.name : undefined;
  const fitMode = pane.config.fitMode === "actual" ? "actual" : "fit";

  const [snap, setSnap] = useState<BlobMetaSnapshot | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [htmlFind, setHtmlFind] = useState<HtmlFind | null>(null);
  const [imgErrorSrc, setImgErrorSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!sha256) return;
    return host.hub.subscribe({ kind: "blob.meta", sha256 }, (s) => setSnap(s));
  }, [host, sha256]);

  const meta = snap?.meta ?? null;
  const displayName = meta?.name || boundName || `${sha256.slice(0, 12)}`;
  const kind = previewKind(meta?.content_type ?? "", displayName);
  const played = embedKind(meta?.content_type ?? "");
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

  useEffect(() => {
    if ((kind !== "text" && kind !== "markdown" && kind !== "html") || !snap || snap.status !== "ready") return;
    if (kind !== "html" && (meta?.size ?? 0) > TEXT_PREVIEW_BYTES) return;
    let live = true;
    unwrap(api.blobText(sha256))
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
  }, [api, kind, snap, meta?.size, sha256]);

  useFindSource(htmlFind?.source ?? null);
  usePageFind(textContent !== null && kind !== "html");

  const setFitMode = (mode: "fit" | "actual") => {
    const patch = { mode: "patch" as const, config: { fitMode: mode } };
    if (host.configurePane) host.configurePane(patch);
    else workspace.getState().configurePane(pane.paneId, patch);
  };

  if (!snap || snap.status === "loading" || snap.status === "idle") {
    return (
      <div className={styles.stateBox}>
        <Skeleton label={`Loading blob ${sha256.slice(0, 12)}…`} lines={2} />
      </div>
    );
  }
  if (snap.status === "error" || !meta) {
    return (
      <div className={styles.stateBox}>
        <Alert>
          Unable to open blob {sha256.slice(0, 12)}: {snap.error ?? "Not found"}
        </Alert>
      </div>
    );
  }

  return (
    <div
      className={styles.root}
      data-testid={`blob-preset-${pane.paneId}`}
      data-item={kind === "image" ? "image" : "file"}
      data-link={`blob:${sha256}`}
      data-name={meta.name || boundName}
      data-shown=""
    >
      <div className={styles.toolbar}>
        <StoreFacts
          label="Blob details"
          rows={[
            ["SHA-256", <span key="s" className={styles.mono}>{sha256.slice(0, 12)}</span>],
            ["Type", meta.content_type || "application/octet-stream"],
            ["Size", meta.size !== undefined ? formatBytes(meta.size) : "—"],
          ]}
        />
        <div className={styles.controls}>
          {kind === "image" && (
            <>
              <Button data-command="preview.fit" size="sm" aria-pressed={fitMode === "fit"} onClick={() => setFitMode("fit")}>
                Fit
              </Button>
              <Button data-command="preview.fit" size="sm" aria-pressed={fitMode === "actual"} onClick={() => setFitMode("actual")}>
                Actual
              </Button>
            </>
          )}
          <Button data-command="app.leave"
            data-control="blob-download"
            size="sm"
            onClick={() => {
              if (links) void links.openLink(`blob:${sha256}`, { explicitExternal: true, download: true });
              else void api.openPortal(`blob:${sha256}`);
            }}
          >
            Open / Download ↗
          </Button>
        </div>
      </div>

      <div className={styles.stage} data-kind={kind} data-find-root="">
        {kind === "image" ? (
          imgErrorSrc === blobSrc ? (
            <div className={styles.stateBox} role="status">
              Preview unavailable for {displayName}.
            </div>
          ) : (
            <img
              src={blobSrc}
              alt={displayName}
              className={fitMode === "fit" ? styles.imgFit : styles.imgActual}
              onError={() => setImgErrorSrc(blobSrc)}
            />
          )
        ) : kind === "text" || kind === "markdown" || kind === "html" ? (
          textError ? (
            <div className={styles.stateBox}>Preview unavailable: {textError}</div>
          ) : textContent !== null && kind === "html" ? (
            <HtmlFrame key={sha256} title={`Preview of ${displayName}`} html={textContent} onFind={setHtmlFind} host={htmlHost} />
          ) : textContent !== null ? (
            <pre className={styles.textPreview}>{textContent}</pre>
          ) : (
            <div className={styles.stateBox}>Loading preview…</div>
          )
        ) : played === "video" || played === "audio" ? (
          <BlobMedia key={blobSrc} kind={played} sha256={sha256} src={blobSrc} name={displayName} shown />
        ) : (
          <div className={styles.stateBox}>
            Binary file ({meta.size !== undefined ? formatBytes(meta.size) : "—"}). Use Open / Download to view externally.
          </div>
        )}
      </div>
    </div>
  );
}
