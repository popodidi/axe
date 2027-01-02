/** Settings, Privacy: what Axe sends and the switches for it, everything recorded on this Mac, and the problem reports on this Mac. */
import { AlertDialog, Button, Dialog, Panel, PanelHead, useToast } from "@axe-os/ui";
import { useCallback, useEffect, useState } from "react";
import type { PrivacyState, Recorded, ReportView, Switch } from "../../shared/privacy";
import { unwrap, useAxe } from "../api";
import { usePrivacy, usePrivacyActions } from "../privacy";
import styles from "./privacy.module.css";
import rows from "./settings-dialog.module.css";
import { Row, SwitchRow } from "./settings-parts";

const DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
export function when(at: number, now = new Date()): string {
  const d = new Date(at * 1000);
  return `${d.toDateString() === now.toDateString() ? "today" : DAY.format(d)}, ${TIME.format(d)}`;
}

const BLOCKED: Record<NonNullable<PrivacyState["blocked"]>, string> = {
  do_not_track: "DO_NOT_TRACK is set on this Mac, so Axe sends nothing by itself but update checks.",
  disabled: "The activity log is off in the axe config file ([telemetry] enabled), so nothing is recorded, and nothing but update checks is sent.",
  config: "The axe config file turns sending off ([telemetry] send).",
  no_address: "This copy of Axe has no address to send to, so nothing leaves this Mac.",
};

/** How it stands, when, and its code; a line may break only before the time. */
function StateLine({ r }: { r: ReportView }) {
  return (
    <>
      {r.openedAt ? "Opened on GitHub" : `Draft by ${r.by ?? (r.agent ? "an agent" : "you")}`} ·{" "}
      <span className={styles.whole}>
        {when(r.openedAt ?? r.at)} · {r.code}
      </span>
    </>
  );
}

export function PrivacySettings() {
  const api = useAxe();
  const toast = useToast();
  const { report } = usePrivacyActions();
  const [state, setState] = usePrivacy();
  const [reports, setReports] = useState<ReportView[]>([]);
  const [shown, setShown] = useState<Recorded | null>(null);
  const [removing, setRemoving] = useState<ReportView | null>(null);
  const load = useCallback(() => void api.privacy.reports().then((r) => r.ok && setReports(r.value)), [api]);
  useEffect(load, [load]);
  if (!state) return null;
  const set = (which: Switch) => (on: boolean) =>
    void api.privacy.set(which, on).then((r) => (r.ok ? setState(r.value) : toast.error("The change was not saved", r.error)));
  const show = async () => {
    try {
      setShown(await unwrap(api.privacy.recorded()));
    } catch (e) {
      toast.error("It could not be read", e instanceof Error ? e.message : undefined);
    }
  };
  const top = [state.serverMax, state.macMax];
  const capped = top.includes("off") ? "off" : top.includes("basic") ? "basic" : null;
  const byAdmin = state.serverMax !== "usage";
  const usageHint = !state.basic
    ? "Needs the version check"
    : capped
      ? byAdmin
        ? "The admin of a server you use turned this off"
        : "The axe config file turned this off"
      : "Features and models used, number of bots, routines and the like, speed, amount of text and run results. The id changes every week";
  return (
    <>
      <Panel className={rows.evenRows} aria-label="What Axe sends">
        <PanelHead label="What Axe sends" meta="Never messages, names, files or keys" />
        {state.blocked && (
          <p className={styles.note} data-testid="privacy-blocked">
            {BLOCKED[state.blocked]}
          </p>
        )}
        <SwitchRow
          label="Version check and crash reports"
          hint={state.serverMax === "off" ? "The admin of a server you use turned this off" : "Checks for new versions and counts active installs. No id"}
          checked={state.basic && state.serverMax !== "off"}
          disabled={state.serverMax === "off"}
          onChange={set("basic")}
        />
        <SwitchRow label="Usage" hint={usageHint} checked={state.usage && !capped} disabled={!state.basic || !!capped} onChange={set("usage")} />
        <Row label="Last sent">{state.lastSent ? when(state.lastSent) : "Never"}</Row>
        <Row label="Your data" hint="Everything recorded on this Mac in the last 7 days">
          <Button data-control="privacy-recorded" variant="ghost" className={rows.textAction} onClick={() => void show()}>
            View
          </Button>
        </Row>
        <Row label="The full list" hint="Everything this version can send, on GitHub">
          <Button data-control="privacy-list" variant="ghost" className={rows.textAction} onClick={() => void api.openExternal(state.specUrl)}>
            See what is sent ↗
          </Button>
        </Row>
      </Panel>
      <Panel className={rows.evenRows} aria-label="Problem reports">
        <PanelHead label="Problem reports" />
        {reports.map((r) => (
          <Row key={r.code} label={r.title} hint={<StateLine r={r} />}>
            <Button data-control="report-review" variant="ghost" className={rows.textAction} onClick={() => report({ code: r.code })}>
              Review
            </Button>
            <Button data-control="report-delete" variant="ghost" className={rows.textAction} aria-label={`Delete ${r.code}`} onClick={() => setRemoving(r)}>
              Delete
            </Button>
          </Row>
        ))}
        <Row label="Something wrong?">
          <Button data-control="report-problem" onClick={() => report(null)}>
            Report a problem…
          </Button>
        </Row>
      </Panel>
      {shown && (
        <Dialog
          open
          onOpenChange={(o) => !o && setShown(null)}
          className={styles.wideList}
          title="Recorded on this Mac"
          description={
            shown.total > shown.lines.length
              ? `The newest ${shown.lines.length.toLocaleString()} of ${shown.total.toLocaleString()} lines. All of them: axe telemetry inspect`
              : "Everything from the last 7 days, newest first."
          }
        >
          {shown.lines.length > 0 ? (
            <pre className={`${styles.review} ${styles.lines}`} tabIndex={0} aria-label="Recorded lines">
              {shown.lines.join("\n")}
            </pre>
          ) : (
            <p className={styles.note}>Nothing is recorded yet.</p>
          )}
          <p className={styles.fine}>Files: {shown.dir}</p>
        </Dialog>
      )}
      <AlertDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Delete ${removing?.code ?? "the report"}?`}
        description={removing?.openedAt ? "Only the copy on this Mac is deleted, with its files. An issue you submitted stays on GitHub." : "It is only on this Mac, and is gone for good."}
        confirmLabel="Delete"
        onConfirm={() => {
          const r = removing;
          setRemoving(null);
          if (r) void api.privacy.remove(r.code).then(load);
        }}
      />
    </>
  );
}
