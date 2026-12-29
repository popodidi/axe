/**
 * "Report a problem", for a person and for what an agent prepared
 * (`axe report draft`). It shows every part of the report, and only what is
 * ticked is in it. The last step opens a filled-in GitHub issue in the
 * browser, which the person submits there; Axe itself posts nothing. Without
 * a GitHub account: Copy, or Keep as draft.
 */
import { Alert, Button, Dialog, layerOpen, useToast } from "@axe-os/ui";
import { useEffect, useRef, useState } from "react";
import { hiddenCount, hiddenParts } from "../../shared/hide";
import { issueBody, issueOf, SECURITY_URL, titleOf } from "../../shared/issue";
import type { ReportFrom, ReportPart, ReportParts } from "../../shared/privacy";
import type { Result } from "../../shared/ipc";
import { useAxe } from "../api";
import styles from "./privacy.module.css";

/** What a person wrote and did not keep: closing the dialog by accident loses nothing. */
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

const PART_NAMES = { "what-happened.txt": "the end of your text", "error-messages.txt": "the error messages", "last-hour.log": "the log" } as const;
const listed = new Intl.ListFormat("en", { type: "conjunction" });

function ReportForm({ parts, onClose }: { parts: ReportParts; onClose: () => void }) {
  const api = useAxe();
  const toast = useToast();
  const [text, setText] = useState(parts.text || unsent);
  const [on, setOn] = useState(() => Object.fromEntries((["system", "activity", "errors", "screenshot"] as const).map((p) => [p, parts.ticked.includes(p)])) as Record<ReportPart, boolean>);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<{ files: string[]; folder: string | null } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const has: Record<ReportPart, boolean> = { system: !!parts.system, activity: parts.activity.length > 0, errors: parts.errors.length > 0, screenshot: !!parts.screenshot };
  const ticked = (Object.keys(on) as ReportPart[]).filter((p) => on[p] && has[p]);
  const words = text.trim();
  const issue = {
    title: titleOf(words),
    text: words,
    system: ticked.includes("system") ? parts.system : null,
    errors: ticked.includes("errors") ? parts.errors.join("\n\n") : "",
    log: ticked.includes("activity") ? parts.activity.join("\n") : "",
  };
  // What the link has no room for: said before anything opens.
  const apart = issueOf(issue).files.map((f): string => PART_NAMES[f.name]);
  if (ticked.includes("screenshot")) apart.push("the screenshot");
  // What is kept is not also the start of the next report.
  const fresh = !parts.text;
  const write = (t: string) => {
    setText(t);
    if (fresh) unsent = t;
  };
  const run = async <T,>(what: Promise<Result<T>>, done: (v: T) => void) => {
    setBusy(true);
    setProblem(null);
    const r = await what;
    setBusy(false);
    if (!r.ok) return setProblem(r.error);
    if (fresh) unsent = "";
    done(r.value);
  };
  const choice = { code: parts.code, text, parts: ticked };
  const open = () => void run(api.privacy.issue(choice), setOpened);
  const keep = () =>
    void run(api.privacy.keep(choice), () => {
      toast.success(`Kept as a draft: ${parts.code}`, "It is in Settings, Privacy.");
      onClose();
    });
  const copy = async () => {
    const r = await api.copyText(issueBody(issue));
    if (r.ok) toast.success("Report copied", ticked.includes("screenshot") ? "The screenshot is not in it." : undefined);
    else setProblem(r.error);
  };
  if (opened)
    return (
      <Dialog
        open
        onOpenChange={(o) => !o && onClose()}
        busy={busy}
        className={styles.report}
        title="Finish on GitHub"
        description="A new issue is open in your browser, filled in. Only you can submit it, and it is public once you do."
        footer={
          <>
            <Button data-control="report-issue" size="md" busy={busy} onClick={open}>
              Open again
            </Button>
            <Button data-control="report-copy" size="md" onClick={() => void copy()} disabled={busy}>
              Copy report
            </Button>
            <Button data-control="report-cancel" size="md" variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <div className={styles.stack} data-testid="report-opened">
          {problem && <Alert>{problem}</Alert>}
          {opened.folder && (
            <div className={styles.sample}>
              <p className={styles.sampleHead}>Drag {opened.files.length === 1 ? "this file" : "these files"} from the folder that opened into the issue</p>
              {opened.files.map((f) => (
                <p key={f} className={styles.file}>
                  {f}
                </p>
              ))}
              <p className={styles.where}>{opened.folder}</p>
            </div>
          )}
          <p className={styles.note}>
            No GitHub account? The report stays in Settings, Privacy for 90 days as <span className={styles.code}>{parts.code}</span>, and you can copy it.
          </p>
        </div>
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
          This opens a <strong className={styles.who}>public</strong> GitHub issue in your browser. Nothing is posted until you submit it there.
        </>
      }
      footer={
        <div className={styles.foot}>
          <Button data-control="report-cancel" size="md" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button data-control="report-keep" size="md" disabled={!words || busy} onClick={keep}>
            Keep as draft
          </Button>
          <Button data-control="report-copy" size="md" disabled={!words || busy} onClick={() => void copy()}>
            Copy
          </Button>
          <Button data-control="report-issue" size="md" variant="primary" busy={busy} disabled={!words} onClick={open}>
            Open GitHub issue
          </Button>
        </div>
      }
    >
      <div className={styles.stack} data-testid="report-dialog">
        {problem && <Alert>{problem}</Alert>}
        {!parts.namesHidden && (parts.agent || parts.errors.length > 0) && (
          <p className={styles.note}>The names of your bots, chats and repositories could not all be looked up. Check that none is in the text or in the error messages.</p>
        )}
        <label className={styles.field}>
          What happened?
          <textarea ref={area} spellCheck className={styles.text} maxLength={9000} placeholder="What did you do, and what went wrong?" value={text} onChange={(e) => write(e.target.value)} />
        </label>
        {Object.values(has).some(Boolean) && (
          <div className={styles.sample} role="group" aria-label="What to include">
            {parts.system && <Part label="App and system" hint={parts.system} on={on.system} onChange={(v) => setOn({ ...on, system: v })} />}
            {has.activity && (
              <Part label="Last hour of the log" hint={`${plural(parts.activity.length, "event")}, codes and timings only`} on={on.activity} onChange={(v) => setOn({ ...on, activity: v })}>
                <pre className={styles.review} tabIndex={0} aria-label="Last hour of the log">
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
        {apart.length > 0 && (
          <p className={styles.note} role="status" data-testid="report-apart">
            The link cannot carry {listed.format(apart)}. Axe opens a folder with {apart.length === 1 ? "that file" : "those files"}, for you to drag into the issue.
          </p>
        )}
        <p className={styles.fine}>
          Is it a security problem?{" "}
          <button data-control="report-security" type="button" className={styles.link} onClick={() => void api.openExternal(SECURITY_URL)}>
            Report it privately
          </button>{" "}
          instead.
        </p>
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
