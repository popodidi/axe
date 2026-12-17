/**
 * Settings → Axe Desktop → Updates (axe-desktop-app.md §3.7): the update channel (Beta:
 * `v*` releases; Edge: every `main` build too), where it comes from
 * (`AXE_DESKTOP_CHANNEL` locks it), what the last check found, Check Now,
 * and the update's action (Download DMG ↗, or Restart to install on a
 * signed build). Switching Edge → Beta never goes back to an older build:
 * one whose database schema is older than this Mac's data is held.
 */
import { Button } from "@axe-os/ui";
import { useState } from "react";
import type { UpdateChannel } from "../../shared/profiles";
import type { UpdateState } from "../../shared/updates";
import { useAxe } from "../api";
import { Row, Segmented } from "./settings-parts";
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
    case "ready":
      return "Update ready";
    case "held":
      return "Update held";
    case "error":
      return "Update check failed";
  }
}

/** Secondary version/build or guidance line beneath the concise status. */
export function updateDetail(s: UpdateState): string | null {
  const r = s.release;
  switch (s.phase) {
    case "up_to_date":
      return `v${s.current}`;
    case "available":
      return `v${r?.version}${s.mode === "unsigned" ? " — download the DMG and drag Axe Desktop into Applications" : ""}`;
    case "downloading":
      return `v${r?.version}`;
    case "ready":
      return `v${r?.version} — restart to install`;
    case "held":
      return `v${r?.version} is not offered: its database schema (${s.held?.remote}) is older than this Mac's (${s.held?.local}), and axe databases only migrate forward. This build stays until a newer one ships.`;
    case "error":
      return s.error;
    default:
      return null;
  }
}

function statusTone(s: UpdateState): "connected" | "warning" | "error" | "neutral" {
  if (s.phase === "error") return "error";
  if (s.phase === "held") return "warning";
  if (s.phase === "up_to_date" || s.phase === "available" || s.phase === "ready") return "connected";
  return "neutral";
}

export function UpdateSettings({ state, channel }: { state: UpdateState | null; channel: UpdateChannel }) {
  const api = useAxe();
  const [error, setError] = useState<string | null>(null);
  const locked = state?.channelFrom === "env";
  const off = !state || state.mode === "off";
  const run = (p: Promise<{ ok: boolean; error?: string }>) => void p.then((r) => setError(r.ok ? null : (r.error ?? "failed")));
  const detail = state ? updateDetail(state) : null;
  const checked = state?.checkedAt ? `Checked ${time(state.checkedAt)}` : null;
  const lastErr = state?.error && state.phase !== "error" ? `Last check: ${state.error}` : null;
  return (
    <>
      <Row label="Channel" hint={locked ? "Set by AXE_DESKTOP_CHANNEL for this launch" : "Beta: releases. Edge: every main build too."}>
        <Segmented<UpdateChannel>
          name="Update channel"
          value={state?.channel ?? channel}
          options={[
            ["beta", "Beta"],
            ["edge", "Edge"],
          ]}
          onChange={(updateChannel) => run(api.setAppSettings({ updateChannel }))}
          disabled={locked}
        />
      </Row>
      {state && (
        <Row label="Status" wide>
          <div className={styles.statusStack}>
            <span className={styles.probe} data-status={statusTone(state)} data-testid="update-status">
              {updateText(state)}
            </span>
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
          </div>
        </Row>
      )}
      <Row label="Version">
        <span className={styles.version} data-testid="desktop-version">v{state?.current ?? "?"}</span>
        <Button onClick={() => run(api.checkUpdates())} disabled={off || state?.phase === "checking"}>
          Check Now
        </Button>
        {state?.phase === "available" && <Button onClick={() => run(api.downloadUpdate())}>Download DMG ↗</Button>}
        {state?.phase === "ready" && (
          <Button variant="primary" onClick={() => run(api.installUpdate())}>
            Restart to install
          </Button>
        )}
      </Row>
      {error && <p className={styles.hint} role="alert">{error}</p>}
    </>
  );
}
