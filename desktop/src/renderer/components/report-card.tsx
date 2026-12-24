/** An agent's problem report in a chat (`axe report draft`): it waits there until the user looks at it. */
import { Button, layerOpen } from "@axe-os/ui";
import { useEffect } from "react";
import { useDraftStore } from "../draft-store";
import { usePrivacyActions } from "../privacy";
import styles from "./privacy.module.css";

/** A draft that came this long ago or longer does not open by itself. */
const FRESH_MS = 30_000;
/** Drafts that opened by themselves, once each. */
const opened = new Set<string>();

export function ReportCard({ blob, by, at }: { blob: string; by: string; at: string }) {
  const { report } = usePrivacyActions();
  const drafts = useDraftStore();
  const sentAt = Date.parse(at);
  useEffect(() => {
    if (opened.has(blob) || !(Date.now() - sentAt < FRESH_MS) || !document.hasFocus() || layerOpen()) return;
    const { activeProfileId, entries } = drafts.getState();
    // Never over something the user is writing.
    if (Object.entries(entries).some(([k, e]) => k.startsWith(`${activeProfileId}\u0000`) && (e.textWire !== "" || e.files.length > 0))) return;
    opened.add(blob);
    report({ blob, by });
  }, [blob, by, sentAt, drafts, report]);
  return (
    <div className={styles.card} data-testid="report-card">
      <span className={styles.incText}>
        Problem report
        <small>Prepared by {by}. Nothing was sent.</small>
      </span>
      <Button data-control="report-review" onClick={() => report({ blob, by })}>
        Review
      </Button>
    </div>
  );
}
