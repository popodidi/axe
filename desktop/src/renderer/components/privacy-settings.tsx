/** Settings, Privacy: what Axe sends and the switches for it, everything recorded on this Mac, and every problem report. */
import { Alert, AlertDialog, Button, Dialog, Panel, PanelHead, useToast } from "@axe-os/ui";
import { useCallback, useEffect, useState } from "react";
import type { PrivacyState, Recorded, ReportFull, ReportView, Switch } from "../../shared/privacy";
import { unwrap, useAxe } from "../api";
import { usePrivacy, usePrivacyActions } from "../privacy";
import styles from "./privacy.module.css";
import { Hid } from "./report-dialog";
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

/** A reason as a sentence of its own: "Axe could not reach the server", "The server asked to wait". */
const sentence = (why: string) => why.charAt(0).toUpperCase() + why.slice(1);

/** How it stands, when, and its code; a line may break only before the time. */
function StateLine({ r }: { r: ReportView }) {
  const who = r.by ?? (r.sent === "person" ? "you" : "an agent");
  return (
    <>
      {r.sentAt ? `Sent by ${who}` : r.failed ? `Not sent. ${sentence(r.failed)}` : `Draft by ${who}`} ·{" "}
      <span className={styles.whole}>
        {when(r.sentAt ?? r.at)} · {r.code}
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
  const [shown, setShown] = useState<{ recorded: Recorded } | { report: ReportFull } | null>(null);
  const [removing, setRemoving] = useState<ReportView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => void api.privacy.reports().then((r) => r.ok && setReports(r.value)), [api]);
  useEffect(load, [load]);
  if (!state) return null;
  const set = (which: Switch) => (on: boolean) =>
    void api.privacy.set(which, on).then((r) => (r.ok ? setState(r.value) : toast.error("The change was not saved", r.error)));
  const show = async (what: Promise<{ recorded: Recorded } | { report: ReportFull }>) => {
    try {
      setShown(await what);
    } catch (e) {
      toast.error("It could not be read", e instanceof Error ? e.message : undefined);
    }
  };
  const retry = async (r: ReportView) => {
    setBusy(r.code);
    const done = await api.privacy.retry(r.code);
    setBusy(null);
    if (!done.ok) toast.error("The report was not sent", done.error);
    else if (done.value.failed) toast.error("The report was not sent", `${sentence(done.value.failed)}. It is still a draft.`);
    else toast.success(`Report sent: ${done.value.code}`);
    load();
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
      : "Features used, speed and run results. The id changes every week";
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
          <Button data-control="privacy-recorded" variant="ghost" className={rows.textAction} onClick={() => void show(unwrap(api.privacy.recorded()).then((recorded) => ({ recorded })))}>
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
        <SwitchRow
          label="Agents can send sanitized reports"
          hint={!state.basic ? "Needs the version check" : capped ? (byAdmin ? "The admin of a server you use turned this off" : "The axe config file turned this off") : "Only error codes, versions and timings. Otherwise they ask you first"}
          checked={state.reports && !capped}
          disabled={!state.basic || !!capped}
          onChange={set("reports")}
        />
        {reports.map((r) => (
          <Row key={r.code} label={r.title} hint={<StateLine r={r} />}>
            {!r.sentAt && r.failed && state.canSend && (
              <Button data-control="report-retry" variant="ghost" className={rows.textAction} busy={busy === r.code} onClick={() => void retry(r)}>
                Retry
              </Button>
            )}
            {!r.sentAt && r.sent !== "automatic" ? (
              <Button data-control="report-review" variant="ghost" className={rows.textAction} onClick={() => report({ code: r.code })}>
                Review
              </Button>
            ) : (
              <Button data-control="report-view" variant="ghost" className={rows.textAction} onClick={() => void show(unwrap(api.privacy.report(r.code)).then((full) => ({ report: full })))}>
                View
              </Button>
            )}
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
      {shown && "recorded" in shown && (
        <Dialog
          open
          onOpenChange={(o) => !o && setShown(null)}
          className={styles.wideList}
          title="Recorded on this Mac"
          description={
            shown.recorded.total > shown.recorded.lines.length
              ? `The newest ${shown.recorded.lines.length.toLocaleString()} of ${shown.recorded.total.toLocaleString()} lines. All of them: axe telemetry inspect`
              : "Everything from the last 7 days, newest first."
          }
        >
          {shown.recorded.lines.length > 0 ? (
            <pre className={`${styles.review} ${styles.lines}`} tabIndex={0} aria-label="Recorded lines">
              {shown.recorded.lines.join("\n")}
            </pre>
          ) : (
            <p className={styles.note}>Nothing is recorded yet.</p>
          )}
          <p className={styles.fine}>Files: {shown.recorded.dir}</p>
        </Dialog>
      )}
      {shown && "report" in shown && <SentReport r={shown.report} onClose={() => setShown(null)} />}
      <AlertDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Delete ${removing?.code ?? "the report"}?`}
        description={removing?.sentAt ? "Only the copy on this Mac is deleted. What was sent stays with us for up to 90 days." : "It was not sent, and is gone for good."}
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

/** A report as it was sent: every field of it. */
function SentReport({ r, onClose }: { r: ReportFull; onClose: () => void }) {
  const { activity, errors, screenshot, text, ...rest } = r.report;
  const lines = Array.isArray(activity) ? activity : [];
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} className={styles.wideList} title={r.title} description={<StateLine r={r} />}>
      <div className={styles.stack}>
        {r.failed && <Alert>{`Not sent. ${sentence(r.failed)}.`}</Alert>}
        {typeof text === "string" && <p className={styles.note}>{text}</p>}
        {Array.isArray(errors) && (
          <div className={styles.review} role="region" aria-label="Error messages" tabIndex={0}>
            {errors.map((e, i) => (
              <p key={i}>
                <Hid text={String(e)} />
              </p>
            ))}
          </div>
        )}
        {typeof screenshot === "string" && <img className={styles.shot} src={`data:image/${screenshot.startsWith("/9j/") ? "jpeg" : "png"};base64,${screenshot}`} alt="The screenshot in this report" />}
        <pre className={`${styles.review} ${styles.lines}`} tabIndex={0} aria-label="All fields">
          {[JSON.stringify(rest, null, 2), ...lines.map((l) => JSON.stringify(l))].join("\n")}
        </pre>
      </div>
    </Dialog>
  );
}
