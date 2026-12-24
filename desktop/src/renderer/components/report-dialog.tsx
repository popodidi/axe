/**
 * "Report a problem", for a person and for what an agent prepared
 * (`axe report draft`). It shows every part of the report, and only what
 * stays ticked is kept or sent. Without an address to send to it says so,
 * and offers to keep or copy the report.
 */
import { Alert, Button, Dialog, layerOpen, useToast } from "@axe-os/ui";
import { useEffect, useRef, useState } from "react";
import { hiddenCount, hiddenParts } from "../../shared/hide";
import type { ReportFrom, ReportPart, ReportParts, ReportView } from "../../shared/privacy";
import { useAxe } from "../api";
import { usePrivacy } from "../privacy";
import styles from "./privacy.module.css";

/** What a person wrote and did not send: closing the dialog by accident loses nothing. */
let unsent = "";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function Hid({ text }: { text: string }) {
  return hiddenParts(text).map((p, i) =>
    typeof p === "string" ? (
      p
    ) : (
      <span key={i} className={styles.hid}>
        {p.hid} hidden
      </span>
    ),
  );
}

function Part({
  label,
  hint,
  on,
  onChange,
  children,
}: {
  label: string;
  hint: string;
  on: boolean;
  onChange: (on: boolean) => void;
  /** What View shows. */
  children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.part}>
      <div className={styles.inc}>
        <label>
          <input type="checkbox" className={styles.box} checked={on} onChange={(e) => onChange(e.target.checked)} />
          <span className={styles.incText}>
            {label}
            <small>{hint}</small>
          </span>
        </label>
        {children && (
          <Button data-control="report-view-part" variant="ghost" aria-expanded={open} aria-label={`${open ? "Hide" : "View"} ${label.toLowerCase()}`} onClick={() => setOpen(!open)}>
            {open ? "Hide" : "View"}
          </Button>
        )}
      </div>
      {open && children}
    </div>
  );
}

function ReportForm({ parts, onClose }: { parts: ReportParts; onClose: () => void }) {
  const api = useAxe();
  const toast = useToast();
  const [privacy, setPrivacy] = usePrivacy();
  const [text, setText] = useState(parts.agent || parts.text ? parts.text : unsent);
  const [on, setOn] = useState(() => Object.fromEntries((["system", "activity", "errors", "screenshot"] as const).map((p) => [p, parts.ticked.includes(p)])) as Record<ReportPart, boolean>);
  const [failed, setFailed] = useState(parts.failed);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<ReportView | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const canSend = privacy?.canSend === true;
  const has: Record<ReportPart, boolean> = { system: !!parts.system, activity: parts.activity.length > 0, errors: parts.errors.length > 0, screenshot: !!parts.screenshot };
  const ticked = (Object.keys(on) as ReportPart[]).filter((p) => on[p] && has[p]);
  // What is kept as a draft is not also the start of the next report.
  const fresh = !parts.agent && !parts.text && !failed;
  const write = (t: string) => {
    setText(t);
    if (fresh) unsent = t;
  };
  const finish = async (send: boolean) => {
    setBusy(true);
    setProblem(null);
    const r = await api.privacy.finish({ id: parts.id, text, parts: ticked }, send);
    setBusy(false);
    if (!r.ok) return setProblem(r.error);
    if (fresh) unsent = "";
    if (r.value.failed) return setFailed(r.value.failed);
    if (send) return setSent(r.value);
    toast.success(`Kept as a draft: ${r.value.code}`, "It is in Settings, Privacy.");
    onClose();
  };
  const copy = async () => {
    const all = [
      text.trim(),
      on.system && parts.system,
      on.errors && parts.errors.length > 0 && `Errors:\n${parts.errors.join("\n\n")}`,
      on.activity && parts.activity.length > 0 && `Last hour:\n${parts.activity.join("\n")}`,
    ];
    const r = await api.copyText(all.filter(Boolean).join("\n\n"));
    if (r.ok) toast.success("Report copied", on.screenshot && has.screenshot ? "The screenshot is not in it." : undefined);
    else setProblem(r.error);
  };
  if (sent)
    return (
      <Dialog
        open
        onOpenChange={(o) => !o && onClose()}
        className={styles.report}
        title="Report sent"
        description="Thank you. We cannot reply to it, so quote its code if you ask us about it."
        footer={
          <>
            <Button size="md" onClick={() => void api.copyText(sent.code).then((r) => r.ok && toast.success("Code copied"))}>
              Copy code
            </Button>
            <Button size="md" variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <p className={styles.note}>
          Code: <span className={styles.code}>{sent.code}</span>. The report stays in Settings, Privacy for 90 days.
        </p>
      </Dialog>
    );
  const hiddenIn = hiddenCount(parts.errors);
  const errorsHint = [plural(parts.errors.length, "error"), "may contain private text", hiddenIn > 0 && `${plural(hiddenIn, "part")} hidden`].filter(Boolean).join(" · ");
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      busy={busy}
      className={styles.report}
      title="Report a problem"
      initialFocus={area}
      description={
        <>
          {parts.agent && (
            <>
              <span className={styles.who}>{parts.by ?? "An agent"}</span> prepared this report.{" "}
            </>
          )}
          {canSend || !privacy ? `Nothing is sent until you press ${failed ? "Retry" : "Send"}.` : "This version of Axe has no address to send reports to yet. You can keep or copy it."}
        </>
      }
      footer={
        <>
          <Button data-control="report-cancel" size="md" onClick={onClose} disabled={busy}>
            {failed ? "Close" : "Cancel"}
          </Button>
          {canSend ? (
            <Button data-control="report-send" size="md" variant="primary" busy={busy} disabled={!text.trim()} onClick={() => void finish(true)}>
              {failed ? "Retry" : "Send report"}
            </Button>
          ) : (
            privacy && (
              <>
                <Button data-control="report-keep" size="md" busy={busy} disabled={!text.trim()} onClick={() => void finish(false)}>
                  Keep as draft
                </Button>
                <Button data-control="report-copy" size="md" variant="primary" disabled={!text.trim() || busy} onClick={() => void copy()}>
                  Copy report
                </Button>
              </>
            )
          )}
        </>
      }
    >
      <div className={styles.stack} data-testid="report-dialog">
        {failed && <Alert>{`The report was not sent: ${failed}. It is kept as the draft ${parts.code}, so you can try again now or later.`}</Alert>}
        {problem && <Alert>{problem}</Alert>}
        {!parts.namesHidden && (parts.agent || parts.errors.length > 0) && (
          <p className={styles.note}>The names of your bots, chats and repositories could not all be looked up. Check that none is in the text or in the error messages.</p>
        )}
        <label className={styles.field}>
          What happened?
          <textarea ref={area} className={styles.text} maxLength={9000} placeholder="What did you do, and what went wrong?" value={text} onChange={(e) => write(e.target.value)} />
        </label>
        {Object.values(has).some(Boolean) && (
          <div className={styles.sample} role="group" aria-label="What to include">
            {parts.system && <Part label="App and system" hint={parts.system} on={on.system} onChange={(v) => setOn({ ...on, system: v })} />}
            {has.activity && (
              <Part label="Last hour of activity" hint={`${plural(parts.activity.length, "event")}, codes and timings only`} on={on.activity} onChange={(v) => setOn({ ...on, activity: v })}>
                <pre className={styles.review} tabIndex={0} aria-label="Last hour of activity">
                  {parts.activity.join("\n")}
                </pre>
              </Part>
            )}
            {has.errors && (
              <Part label="Error messages" hint={errorsHint} on={on.errors} onChange={(v) => setOn({ ...on, errors: v })}>
                <div className={styles.review} tabIndex={0} role="region" aria-label="Error messages">
                  {parts.errors.map((e, i) => (
                    <p key={i}>
                      <Hid text={e} />
                    </p>
                  ))}
                </div>
              </Part>
            )}
            {parts.screenshot && (
              <Part label="Screenshot of this window" hint="Shows whatever was open" on={on.screenshot} onChange={(v) => setOn({ ...on, screenshot: v })}>
                <img className={styles.shot} src={parts.screenshot} alt="The window before this dialog opened" />
              </Part>
            )}
          </div>
        )}
        {privacy?.basic && privacy.serverMax === "usage" && privacy.macMax === "usage" && (
          <label className={styles.auto}>
            <input
              type="checkbox"
              className={styles.box}
              checked={privacy.reports}
              onChange={(e) => void api.privacy.set("reports", e.target.checked).then((r) => r.ok && setPrivacy(r.value))}
            />
            <span className={styles.incText}>
              Let agents send sanitized reports automatically
              <small>Only error codes, versions and timings. Never anything you or an agent wrote.</small>
            </span>
          </label>
        )}
      </div>
    </Dialog>
  );
}

/** Settings or a menu that opened this closes first: the screenshot is of the window behind it. */
async function layersClosed() {
  for (let i = 0; layerOpen() && i < 12; i++) await new Promise((r) => setTimeout(r, 30));
}

/** Collects the report first, so that its screenshot does not show this dialog. */
export function ReportDialog({ from, onClose }: { from: ReportFrom; onClose: () => void }) {
  const api = useAxe();
  const [parts, setParts] = useState<ReportParts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => live && setSlow(true), 700);
    void (async () => {
      await layersClosed();
      if (!live) return;
      const r = await api.privacy.open(from);
      if (!live) return;
      if (r.ok) setParts(r.value);
      else setError(r.error);
    })();
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [api, from]);
  if (parts) return <ReportForm parts={parts} onClose={onClose} />;
  if (!error && !slow) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} className={styles.report} title="Report a problem" footer={<Button size="md" onClick={onClose}>{error ? "Close" : "Cancel"}</Button>}>
      {error ? <Alert>{`The report could not be opened: ${error}`}</Alert> : <p className={styles.note} role="status">Collecting what goes into the report…</p>}
    </Dialog>
  );
}
