/**
 * Settings → Axe Desktop → Updates (axe-desktop-app.md §3.7): the app's
 * channel (Axe: releases; Axe Edge: every `main` build; no switch, the app
 * is the channel), what the last check found, Check Now, and the update's
 * action (Download DMG ↗; on a signed build Restart to install, or Retry
 * after a failed download, with a Download manually link from the second
 * failure in a row; for
 * someone who chose Edge, "Edge builds now ship as Axe Edge" with
 * Download Axe Edge ↗ instead of "Up to date"). Axe
 * offers only releases inside the active profile's server range: a newer
 * one "is available once <host> updates"; a server outside the range says
 * who to update; another profile whose server stops below the offer is
 * named in a footnote (shared/desktop-compat.ts).
 */
import { Button } from "@axe-os/ui";
import { useState } from "react";
import { offersManualDownload, type UpdateState } from "../../shared/updates";
import { useAxe } from "../api";
import { Row } from "./settings-parts";
import styles from "./settings-dialog.module.css";

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");

/** Concise primary status line for where updates stand. */
export function updateText(s: UpdateState): string {
  switch (s.phase) {
    case "idle":
      return s.mode === "off" ? "Updates are checked in the installed app" : "Not checked yet";
    case "checking":
      return "Checking…";
    case "up_to_date":
      return "Up to date";
    case "available":
      return "Update available";
    case "downloading":
      return "Downloading update…";
    case "failed":
      return "Download failed";
    case "ready":
      return "Update ready";
    case "held":
      return "Update held";
    case "moved":
      return "Edge builds now ship as Axe Edge";
    case "error":
      return "Update check failed";
  }
}

/** Secondary version/build or guidance line beneath the concise status. */
export function updateDetail(s: UpdateState): string | null {
  const r = s.release;
  switch (s.phase) {
    case "up_to_date":
      return s.capped ? `Up to date for ${s.capped.host} (${s.current}). Axe ${s.capped.latest} is available once ${s.capped.host} updates.` : `v${s.current}`;
    case "available":
      return `v${r?.version}${s.mode === "unsigned" ? " — download the DMG and drag Axe into Applications" : ""}`;
    case "downloading":
    case "failed":
      return `v${r?.version}`;
    case "ready":
      return `v${r?.version} — restart to install`;
    case "held":
      return `v${r?.version} is not offered: its database schema (${s.held?.remote}) is older than this Mac's (${s.held?.local}), and axe databases only migrate forward. This build stays until a newer one ships.`;
    case "moved":
      return `Axe Edge v${r?.version} installs beside Axe and offers to bring your profiles over. Axe stays on releases (v${s.current}).`;
    case "error":
      return s.error;
    default:
      return null;
  }
}

/** The active server's range when this app is outside it (null: inside, or no range). */
export function rangeText(s: UpdateState): string | null {
  const v = s.server;
  if (!v || v.fit === "in_range") return null;
  if (v.fit === "app_too_old") return `Update Axe to connect to ${v.host}: it requires Axe ${v.range.min} or newer (you have ${s.current}).`;
  return `Update server ${v.host} to connect: Axe ${s.current} is newer than it supports (up to ${v.range.max}).`;
}

/** Profiles whose server stops below the offered release. */
export function elsewhereText(s: UpdateState): string | null {
  const r = s.release;
  if (!r || !s.elsewhere.length || (s.phase !== "available" && s.phase !== "downloading" && s.phase !== "failed" && s.phase !== "ready")) return null;
  const names = s.elsewhere.map((o) => `${o.profile} (${o.host}, up to ${o.range.max})`).join(", ");
  return `v${r.version} is newer than ${names} supports: update ${s.elsewhere.length > 1 ? "those servers" : "that server"} before switching to ${s.elsewhere.length > 1 ? "them" : "it"}.`;
}

function statusTone(s: UpdateState): "connected" | "warning" | "error" | "neutral" {
  if (s.phase === "error" || s.phase === "failed") return "error";
  if (s.phase === "held") return "warning";
  if (s.phase === "up_to_date" || s.phase === "available" || s.phase === "ready") return "connected";
  return "neutral";
}

export function UpdateSettings({ state }: { state: UpdateState | null }) {
  const api = useAxe();
  const [error, setError] = useState<string | null>(null);
  const off = !state || state.mode === "off";
  const run = (p: Promise<{ ok: boolean; error?: string }>) => void p.then((r) => setError(r.ok ? null : (r.error ?? "failed")));
  const detail = state ? updateDetail(state) : null;
  const checked = state?.checkedAt ? `Checked ${time(state.checkedAt)}` : null;
  const lastErr = state?.error && state.phase !== "error" ? `Last check: ${state.error}` : null;
  const range = state ? rangeText(state) : null;
  const elsewhere = state ? elsewhereText(state) : null;
  return (
    <>
      <Row label="Channel" hint={state?.channel === "edge" ? "Axe Edge: every main build" : "Axe: releases, within the active server's range"}>
        <span data-testid="update-channel">{state?.channel === "edge" ? "Edge" : "Stable"}</span>
      </Row>
      {state && (
        <Row label="Status" wide>
          <div className={styles.statusStack}>
            <span className={styles.probe} data-status={statusTone(state)} data-testid="update-status">
              {updateText(state)}
            </span>
            {state.phase === "failed" && state.failure && (
              <div className={styles.statusMeta} data-testid="update-failure">
                <span>{state.failure.reason}</span>
                {offersManualDownload(state) && (
                  <button type="button" className={styles.metaLink} data-command="updates.install" data-control="update-manual" onClick={() => run(api.downloadUpdate())}>
                    Download manually ↗
                  </button>
                )}
              </div>
            )}
            {(detail || checked) && (
              <div className={styles.statusMeta} data-testid="update-detail">
                {detail && <span>{detail}</span>}
                {detail && checked && (
                  <span className={styles.statusSep} aria-hidden="true">
                    ·
                  </span>
                )}
                {checked && <span>{checked}</span>}
              </div>
            )}
            {lastErr && (
              <div className={styles.statusMeta} data-testid="update-last-error">
                <span>{lastErr}</span>
              </div>
            )}
            {range && (
              <div className={styles.statusMeta} data-testid="update-range">
                <span>{range}</span>
              </div>
            )}
            {elsewhere && (
              <div className={styles.statusMeta} data-testid="update-elsewhere">
                <span>{elsewhere}</span>
              </div>
            )}
          </div>
        </Row>
      )}
      <Row label="Version">
        <span className={styles.version} data-testid="desktop-version">v{state?.current ?? "?"}</span>
        <Button data-command="updates.check" data-control="update-check" onClick={() => run(api.checkUpdates())} disabled={off || state?.phase === "checking"}>
          Check Now
        </Button>
        {state?.phase === "available" && <Button data-command="updates.install" onClick={() => run(api.downloadUpdate())}>Download DMG ↗</Button>}
        {state?.phase === "failed" && <Button data-command="updates.install" data-control="update-retry" onClick={() => run(api.checkUpdates())}>Retry</Button>}
        {state?.phase === "moved" && <Button data-command="updates.install" onClick={() => run(api.downloadUpdate())}>Download Axe Edge ↗</Button>}
        {state?.phase === "ready" && (
          <Button data-command="updates.install" data-control="update-install" variant="primary" onClick={() => run(api.installUpdate())}>
            Restart to install
          </Button>
        )}
      </Row>
      {error && <p className={styles.hint} role="alert">{error}</p>}
    </>
  );
}
