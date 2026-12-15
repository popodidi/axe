/**
 * Settings → Updates (axe-desktop-app.md §3.7): the update channel (Beta:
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
import styles from "./settings-dialog.module.css";

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");

/** One sentence for where updates stand. */
export function updateText(s: UpdateState): string {
  const r = s.release;
  switch (s.phase) {
    case "idle":
      return s.mode === "off" ? "Updates are checked in the installed app" : "Not checked yet";
    case "checking":
      return "Checking…";
    case "up_to_date":
      return `Up to date (v${s.current})`;
    case "available":
      return `v${r?.version} is available${s.mode === "unsigned" ? ": download the DMG and drag Axe Desktop into Applications" : ""}`;
    case "downloading":
      return `Downloading v${r?.version}…`;
    case "ready":
      return `v${r?.version} is ready: restart to install`;
    case "held":
      return `v${r?.version} is not offered: its database schema (${s.held?.remote}) is older than this Mac's (${s.held?.local}), and axe databases only migrate forward. This build stays until a newer one ships.`;
    case "error":
      return `The last check failed: ${s.error}`;
  }
}

export function UpdateSettings({
  state,
  channel,
  radio,
  Row,
}: {
  state: UpdateState | null;
  channel: UpdateChannel;
  radio: (name: string, value: UpdateChannel, options: [UpdateChannel, string][], on: (v: UpdateChannel) => void, disabled?: boolean) => React.ReactNode;
  Row: (p: { label: string; children: React.ReactNode }) => React.ReactNode;
}) {
  const api = useAxe();
  const [error, setError] = useState<string | null>(null);
  const locked = state?.channelFrom === "env";
  const off = !state || state.mode === "off";
  const run = (p: Promise<{ ok: boolean; error?: string }>) => void p.then((r) => setError(r.ok ? null : (r.error ?? "failed")));
  return (
    <>
      <Row label="Channel">
        {radio("Update channel", state?.channel ?? channel, [["beta", "Beta"], ["edge", "Edge"]], (updateChannel) => run(api.setAppSettings({ updateChannel })), locked)}
        <span className={styles.hint}>{locked ? "Set by AXE_DESKTOP_CHANNEL for this launch" : "Beta: releases. Edge: every main build too."}</span>
      </Row>
      {state && (
        <Row label="Status">
          <span className={styles.probe} data-status={state.phase === "error" || state.phase === "held" ? "warning" : "connected"} data-testid="update-status">
            {updateText(state)}
          </span>
          {state.error && state.phase !== "error" && <span className={styles.hint}>Last check: {state.error}</span>}
          {state.checkedAt && <span className={styles.hint}>Checked {time(state.checkedAt)}</span>}
        </Row>
      )}
      <Row label="Version">
        <code className={styles.path}>v{state?.current ?? "?"}</code>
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
