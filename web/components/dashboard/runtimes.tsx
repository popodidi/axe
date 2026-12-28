"use client";
import { useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useLive } from "../../lib/live-load";
import {
  addChoices,
  display,
  managedRows,
  methodLabel,
  onNode,
  type NodeRow,
  providerLabel,
  sealedFor,
  shortFingerprint,
  type RuntimeLogin,
  type RuntimeReport,
  type RuntimesView,
  type WebLogin,
  type QuotaBar,
} from "../../lib/runtimes";
import { StatusPill } from "@axe-os/ui";
import { inlineFields, sealInline, sealPath, type SealPath } from "../../lib/seal-inline";
import { getJson } from "../../lib/store";
import { errorText, portalWrite } from "../../lib/portal-write";
import { age } from "../../lib/node";
import {
  Alert,
  AlertDialog,
  Button,
  CopyButton,
  Dialog,
  EmptyState,
  Input,
  Panel,
  PanelHead,
  Select,
  Skeleton,
  Table,
  Td,
  Th,
  useToast,
} from "../ui";
import { BudgetBar } from "./budget-bar";
import { useCopy } from "./copy-actions";
import { StateBadge } from "./side-pane";
import { nodeStatus, nodeTitle, type NodeView } from "../../lib/nodes";
import stats from "./stats.module.css";
import styles from "./runtimes.module.css";

const write = portalWrite;

/** Logins and installs finish on the node, whose report says so at once. */
function useRuntimes(base: string, node: string | null, enabled = true) {
  const { value, error, refresh } = useLive<RuntimesView>(
    (signal) => getJson<RuntimesView>(`${base}${onNode("/api/runtimes", node)}`, { signal }),
    `${base} ${node}`,
    ["runtimes", "node"],
    enabled,
  );
  return { state: value || error ? { data: value ?? undefined, error: error || undefined } : null, reload: refresh };
}

/** The enrolled nodes (`GET /api/nodes`, not removed); none while `skip`. */
export function useNodes(base: string, skip = false): NodeRow[] {
  const [nodes, setNodes] = useState<NodeRow[]>([]);
  useEffect(() => {
    if (skip) return;
    const c = new AbortController();
    getJson<NodeRow[]>(`${base}/api/nodes`, { signal: c.signal })
      .then((l) => setNodes(l.filter((n) => n.state !== "removed")))
      .catch(() => {});
    return () => c.abort();
  }, [base, skip]);
  return nodes;
}

/**
 * The server's own node (`GET /api/node`: the one it reports for and runs
 * on when a request names none); null while loading or with none.
 */
export function useOwnNode(base: string): string | null {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const c = new AbortController();
    getJson<{ id?: string } | null>(`${base}/api/node`, { signal: c.signal })
      .then((v) => setId(typeof v?.id === "string" ? v.id : null))
      .catch(() => {});
    return () => c.abort();
  }, [base]);
  return id;
}

/**
 * A login in the portal: choose a method or a provider, then open the link
 * or form it gives. `others`: Claude's providers shown after its own methods.
 */
type Login = { runtime: RuntimeReport; started?: WebLogin; busy?: boolean; via?: RuntimeLogin; others?: boolean };

/**
 * A login's steps (the Add runtime dialog's second stage, a row's Log in,
 * and the New Bot dialog's inline panel): the methods or providers, then
 * the sign-in link and code, then the secret. Where the page can seal
 * (`lib/seal-inline.ts`: Axe Desktop's pane, or a secure context) the form's
 * fields sit in the dialog and are sealed before they are sent; otherwise
 * the sealed form page's link and a box for its reply. A reply that is not
 * the form's sealed reply is marked invalid beside the box; a server error
 * stays in an alert so the owner can fix it and send again.
 */
function LoginBody({
  base,
  login,
  onStart,
  onDone,
  onSending,
}: {
  base: string;
  login: Login;
  onStart: (m: RuntimeLogin) => void;
  onDone: (note: string) => void;
  onSending?: (sending: boolean) => void;
}) {
  const [reply, setReply] = useState("");
  const [path, setPath] = useState<SealPath>(() => sealPath());
  const [values, setValues] = useState<Record<string, string>>({});
  const [invalid, setInvalid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [others, setOthers] = useState(!!login.others);
  const id = useId();
  const r = login.runtime;
  const s = login.started;
  const form = s?.form;
  const methods = r.logins ?? [];
  const providers = r.login_providers ?? [];
  // Per provider (OpenCode, Pi): the providers are its logins. Otherwise
  // (Claude) they are one more choice that replaces its own login.
  const perProvider = methods.length === 0;
  const provider = providers.find((p) => p.id === login.via?.provider);
  const busy = (on: boolean) => {
    setSending(on);
    onSending?.(on);
  };
  // The form's fields, laid out here when this page can seal them.
  const fields = useMemo(() => (form && path !== "form" ? inlineFields(form.link, form.form) : null), [form, path]);
  const inline = path !== "form" && !!fields;
  const filled = !!fields?.every((f) => !f.required || (values[f.name] ?? "") !== "");
  const send = async () => {
    if (!form) return;
    let sealed: string | null;
    busy(true);
    setInvalid(null);
    setError(null);
    try {
      if (inline) {
        sealed = await sealInline(path, form.link, form.form, values, form.fingerprint);
      } else {
        sealed = sealedFor(reply, form.form);
        if (!sealed) {
          setInvalid(`Paste the whole reply the form page made: it starts with sealed.v1.${form.form.slice(0, 8)}…`);
          return;
        }
      }
      const v = await write<{ state: string; error?: string | null }>(
        base,
        "POST",
        `/api/forms/${form.form}/submit`,
        { sealed },
      );
      if (v.error) setError(v.error);
      else onDone(`Sent to the node (${v.state}). ${r.display_name ?? display(r.name)} is checked next; its state updates here.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      busy(false);
    }
  };
  return (
    <div className={styles.steps}>
      {!s ? (
        <>
          {methods.length > 0 && (
            <div className={styles.methods} role="group" aria-label="Login method">
              {methods.map((m) => (
                <Button
                  key={m.method}
                  size="md"
                  {...pressed(login.busy, !login.via?.provider && login.via?.method === m.method)}
                  onClick={() => onStart(m)}
                >
                  {methodLabel(m)}
                </Button>
              ))}
              {providers.length > 0 && !others && (
                <Button variant="ghost" size="md" onClick={() => setOthers(true)}>
                  Other provider…
                </Button>
              )}
            </div>
          )}
          {providers.length > 0 && (perProvider || others) && (
            <>
              <p className={styles.muted}>
                {perProvider
                  ? "Pick a provider and paste its API key. You pay the provider per use; add more providers later."
                  : "Run on another provider's models: its API key replaces this runtime's login. You pay the provider per use."}
              </p>
              <div className={styles.methods} role="group" aria-label="Provider">
                {providers.map((p) => (
                  <Button
                    key={p.id}
                    size="md"
                    {...pressed(login.busy, login.via?.provider === p.id)}
                    onClick={() => onStart({ method: "api_key", label: "API key", provider: p.id })}
                  >
                    {providerLabel(p)}
                  </Button>
                ))}
              </div>
            </>
          )}
          {login.busy && <p className={styles.muted} role="status">Starting the login on the node…</p>}
        </>
      ) : (
        <>
          {provider && (
            <p>
              {provider.custom
                ? `Give the server's base URL and its API key ${inline ? "below" : "in the form"}.`
                : `Paste your ${provider.label} API key ${inline ? "below" : "in the form"}.`}
              {provider.console && (
                <>
                  {" "}
                  Get one at{" "}
                  <a href={`https://${provider.console}`} target="_blank" rel="noopener noreferrer">
                    {provider.console}
                  </a>
                  .
                </>
              )}
            </p>
          )}
          {s.device?.url && (
            <p>
              Sign in:{" "}
              <a href={s.device.url} target="_blank" rel="noopener noreferrer">
                {s.device.url}
              </a>
              {s.device.code && (
                <>
                  {" "}
                  and enter the code <code className={styles.code}>{s.device.code}</code>
                </>
              )}
            </p>
          )}
          {s.device && !s.device.url && <pre className={styles.output}>{s.device.output}</pre>}
          {form && inline && fields && (
            <>
              <p>
                {s.device ? "Then paste the code the page shows below. " : provider ? "" : "Paste the secret below. "}
                {path === "desktop" ? "Axe Desktop encrypts it" : "It is encrypted in your browser"} to the node&apos;s key
                {form.fingerprint ? (
                  <>
                    {" "}
                    (fingerprint <code>{form.fingerprint}</code>)
                  </>
                ) : null}{" "}
                before it is sent, so the server never sees it.
              </p>
              {fields.map((f, i) => (
                <label key={f.name} className={styles.reply}>
                  <span>{f.label ? f.label[0].toUpperCase() + f.label.slice(1) : f.name}</span>
                  <Input
                    type={f.type === "secret" ? "password" : "text"}
                    name={f.name}
                    spellCheck={false}
                    autoComplete="off"
                    required={f.required}
                    value={values[f.name] ?? ""}
                    data-login-focus={i === 0 ? "" : undefined}
                    onChange={(e) => {
                      setValues((v) => ({ ...v, [f.name]: e.target.value }));
                      setError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && filled && !sending) void send();
                    }}
                  />
                </label>
              ))}
              <div className={styles.methods}>
                <Button variant="primary" size="md" busy={sending} disabled={!sending && !filled} onClick={send}>
                  Send to node
                </Button>
                <Button variant="ghost" size="md" disabled={sending} onClick={() => setPath("form")}>
                  Use the sealed form page instead
                </Button>
              </div>
            </>
          )}
          {form && !inline && (
            <>
              <p>
                {s.device ? "Then paste the code the page shows into " : "Put the secret in "}
                the{" "}
                <a href={form.link} target="_blank" rel="noopener noreferrer">
                  sealed form
                </a>
                : it encrypts in your browser to the node&apos;s key
                {form.fingerprint ? (
                  <>
                    {" "}
                    (fingerprint <code>{form.fingerprint}</code>)
                  </>
                ) : null}
                , so the server never sees it. Copy the sealed reply it gives and paste it here.
              </p>
              <label className={styles.reply}>
                <span>Sealed reply</span>
                <textarea
                  rows={3}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={`sealed.v1.${form.form.slice(0, 8)}…`}
                  value={reply}
                  aria-invalid={invalid ? true : undefined}
                  aria-describedby={invalid ? `${id}-invalid` : undefined}
                  data-login-focus=""
                  onChange={(e) => {
                    setReply(e.target.value);
                    setInvalid(null);
                  }}
                />
              </label>
              {invalid && (
                <p id={`${id}-invalid`} className={styles.invalid} role="alert">
                  {invalid}
                </p>
              )}
              <div>
                <Button variant="primary" size="md" busy={sending} disabled={!sending && !reply.trim()} onClick={send}>
                  Send to node
                </Button>
              </div>
            </>
          )}
          {!form && s.device && (
            <p className={styles.muted}>The runtime turns ok here once the sign-in completes.</p>
          )}
        </>
      )}
      {error && <Alert>{error}</Alert>}
    </div>
  );
}

/**
 * The sign-in stage before its choices: what the node is doing for the
 * runtime just added (task 4271). Its report is due in a second or two; the
 * first add of a tool installs its CLI first, which takes longer and says
 * so; a failed install says why.
 */
function Waiting({
  row,
  name,
  tool,
  where,
}: {
  row?: { report: RuntimeReport; error: string | null };
  name: string;
  tool?: string;
  where: string;
}) {
  const state = row?.report.state;
  if (state === "not_installed")
    return (
      <Alert>
        The {tool ?? display(name)} CLI could not be installed on {where}
        {row?.error ? `: ${row.error}` : "."} Cancel the add, or install it from its row and log in there.
      </Alert>
    );
  const text =
    state === "installing"
      ? `Installing the ${tool ?? display(name)} CLI on ${where}. The first ${tool ?? display(name)} runtime installs it; the sign-in choices appear here when it is ready, usually within a minute.`
      : `Getting ${display(name)} ready on ${where}…`;
  return (
    <div className={styles.steps}>
      <p className={styles.muted}>{text}</p>
      <Skeleton label={text} lines={2} />
    </div>
  );
}

/** The inline login panel (the New Bot dialog's runtime step). */
function LoginPanel({
  base,
  login,
  pending,
  onStart,
  onClose,
  onDone,
}: {
  base: string;
  login: Login;
  /** Still waiting for its first login: closing cancels the add. */
  pending: boolean;
  onStart: (m: RuntimeLogin) => void;
  onClose: () => void;
  onDone: (note: string) => void;
}) {
  const r = login.runtime;
  return (
    <Panel aria-label={`Log in ${r.display_name ?? r.name}`} className={styles.login}>
      <PanelHead label={`Log in ${r.display_name ?? r.name}`}>
        <Button variant="ghost" onClick={onClose}>
          {pending ? "Cancel" : "Close"}
        </Button>
      </PanelHead>
      {pending && (
        <p className={styles.muted}>
          {r.display_name ?? display(r.name)} is added once this login passes. Cancel removes it.
        </p>
      )}
      <LoginBody base={base} login={login} onStart={onStart} onDone={onDone} />
    </Panel>
  );
}

/** A runtime's state as the shared state pill (Quiet: working neutral-done,
 * waiting pending, broken in danger). */
function pillState(r: RuntimeReport, state: string): string {
  if (r.pending) return "pending";
  if (state.startsWith("working")) return state === "working" ? "done" : "blocked";
  if (r.state === "installing") return "in_progress";
  if (r.never_logged_in) return "waiting";
  return "escalated";
}

/** The Add runtime dialog's stage: pick a tool, then sign in to the runtime. */
type Stage = { stage: "pick" } | { stage: "login"; name: string };

/** What the Runtimes section offers to its page: open the Add runtime dialog
 * (Get started's runtime step); false when this node adds none here. */
export type RuntimesControls = { add: () => boolean };

/**
 * The node's runtimes and their management (design §3.3, task 2993): add a
 * runtime of any harness the server lists (task 3015), install its CLI, log
 * in or re-login (a method, or a provider's API key; a sealed form
 * encrypted to the node's key, or a device sign-in link), check,
 * retry and remove, without Telegram. Each action is a portal write, the
 * same set as before (owner pref #5412).
 *
 * In Settings (task 3495, store doc axe-settings-ux.md §5): one Panel (task
 * 3593, like the other pages) with an Add runtime button that opens a dialog (pick the tool, then sign in);
 * a row's Log in opens the same dialog at its sign-in. On a phone the table
 * is a list of cards. `inline`: the add control, the login panel and the
 * table without the section's header (the New Bot dialog's runtime step,
 * task 2996), already inside a dialog.
 */
/** A node's group in Settings → Runtimes (task 3724): the node and whether it is the server's own. */
export type RuntimesGroup = { node: NodeView; own: boolean };

export function Runtimes({
  base,
  inline = false,
  controls,
  node,
  group,
}: {
  base: string;
  /** One node's group in Settings → Runtimes (task 3724): headed by the
   * node's name, state and key fingerprint; `node` names it too. */
  group?: RuntimesGroup;
  /** The node whose runtimes these are (the New bot form's node); without
   * it, the only node, or with several the one picked here (task 3574). */
  node?: string | null;
  /** Only the add control and the table (the New bot form); otherwise the
   * Runtimes section of Settings (task 3031). */
  inline?: boolean;
  controls?: Ref<RuntimesControls | null>;
}) {
  const nodes = useNodes(base, node !== undefined);
  const [picked, setPicked] = useState<string | null>(null);
  const several = node === undefined && nodes.length > 1;
  // Runtimes are each node's own: with several nodes every read and change names one.
  const at = node !== undefined ? node : several ? (picked ?? nodes[0].name) : null;
  // An offline node's runtimes cannot be read; its group says so.
  const offline = !!group && !group.node.connected;
  // A runtime just added, until it can sign in (its login opens then).
  const [added, setAdded] = useState<string | null>(null);
  const { state, reload } = useRuntimes(base, at, !offline);
  // Outcomes go to the app-wide toast stack (errors assertively).
  const toast = useToast();
  const copy = useCopy();
  const setNote = useCallback(
    (n: { text: string; error?: boolean } | null) => {
      if (n) toast.show(n.error ? "error" : "success", n.text);
    },
    [toast],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [login, setLogin] = useState<Login | null>(null);
  // The runtime the remove dialog names; kept while the dialog closes.
  const [removing, setRemoving] = useState<RuntimeReport | null>(null);
  const [editing, setEditing] = useState<RuntimeReport | null>(null);
  const [draft, setDraft] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  const editFrom = useRef<HTMLElement | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  // The Add runtime dialog (Settings only).
  const [stage, setStage] = useState<Stage | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [harness, setHarness] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const removeFrom = useRef<HTMLElement | null>(null);
  const firstChoice = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const v = state?.data;
  const rows = v ? managedRows(v) : [];
  const act = async (key: string, run: () => Promise<string>) => {
    setBusy(key);
    try {
      setNote({ text: await run() });
    } catch (e) {
      setNote({ text: errorText(e), error: true });
    } finally {
      setBusy(null);
      reload();
    }
  };
  const choices = v ? addChoices(v) : [];
  const canAdd = !!v?.managed && choices.length > 0;
  // Inline (New Bot): the tool picker and Add, as before.
  const [inlinePick, setInlinePick] = useState("");
  const pick = choices.find((c) => c.value === inlinePick) ?? choices[0];
  const addInline = (harness: string) =>
    act(`add:${harness}`, async () => {
      const r = await write<{ runtime: string }>(base, "POST", onNode("/api/runtimes", at), { harness });
      setAdded(r.runtime);
      return `Added ${r.runtime}. Log it in to start using it.`;
    });
  const startLogin = async (r: RuntimeReport, m: RuntimeLogin) => {
    const others = !!m.provider && (r.logins ?? []).length > 0;
    setLogin({ runtime: r, busy: true, others, via: m });
    try {
      const started = await write<WebLogin>(base, "POST", onNode(`/api/runtimes/${r.name}/login`, at), {
        method: m.method,
        ...(m.provider ? { provider: m.provider } : {}),
        via: "web",
      });
      setLogin({ runtime: r, started, via: m });
    } catch (e) {
      setLogin({ runtime: r, others });
      setNote({ text: errorText(e), error: true });
    }
  };
  const openDialog = (s: Stage, from: HTMLElement | null) => {
    opener.current = from;
    setStage(s);
    setDialogOpen(true);
  };
  const openLogin = (r: RuntimeReport, from: HTMLElement | null) => {
    const methods = r.logins ?? [];
    if (!inline) openDialog({ stage: "login", name: r.name }, from);
    if (methods.length === 1 && !(r.login_providers ?? []).length) void startLogin(r, methods[0]);
    else setLogin({ runtime: r });
  };
  const openAdd = (from: HTMLElement | null) => {
    setHarness("");
    setAddError(null);
    setLogin(null);
    openDialog({ stage: "pick" }, from);
  };
  useImperativeHandle(controls, () => ({
    add: () => {
      if (!canAdd) return false;
      openAdd(document.activeElement instanceof HTMLElement ? document.activeElement : null);
      return true;
    },
  }));
  const chosen = choices.find((c) => c.value === harness);
  const addChosen = async () => {
    if (!chosen) return;
    setAdding(true);
    setAddError(null);
    try {
      const r = await write<{ runtime: string }>(base, "POST", onNode("/api/runtimes", at), { harness: chosen.value });
      setAdded(r.runtime);
      setStage({ stage: "login", name: r.runtime });
      reload();
    } catch (e) {
      setAddError(errorText(e));
    } finally {
      setAdding(false);
    }
  };
  // A runtime just added opens its login (the choice of method or
  // provider) once the node reports it ready to sign in: derived state, set
  // while rendering. The first add of a tool installs its CLI first (task
  // 4271): it waits through `installing`, and stops waiting if the install
  // fails (`not_installed`; the dialog says why).
  const fresh = added ? rows.find((x) => x.report.name === added) : undefined;
  if (fresh && (fresh.actions.login || fresh.report.state !== "installing")) {
    setAdded(null);
    if (fresh.actions.login && !login) setLogin({ runtime: fresh.report });
  }
  // The dialog's runtime as the node reports it now.
  const staged = stage?.stage === "login" ? rows.find((x) => x.report.name === stage.name) : undefined;
  // An add the owner abandons leaves no runtime (task 3017): the login of a
  // runtime still waiting for its first login cancels the add when closed.
  // The server keeps a runtime whose login passed meanwhile.
  const loginName = login?.runtime.name ?? (stage?.stage === "login" ? stage.name : null);
  const loginReport = loginName ? rows.find((x) => x.report.name === loginName)?.report : undefined;
  const loginPending =
    !!loginName && (loginReport ? !!loginReport.pending : (login?.runtime.pending ?? stage?.stage === "login"));
  const cancelAdd = (name: string) =>
    act(`cancel:${name}`, async () => {
      await write(base, "DELETE", onNode(`/api/runtimes/${name}?pending=1`, at));
      return `Cancelled: ${display(name)} was not added.`;
    });
  // The same when the login goes away with its surface (the New Bot dialog
  // closed, another view opened) before a login was sent. A device login
  // with no form may still finish on its own: the node removes that one if
  // it does not.
  const abandoned = useRef<string | null>(null);
  useEffect(() => {
    const deviceOnly = !!login?.started?.device && !login?.started?.form;
    const open = inline ? !!login : dialogOpen;
    // The path names the runtime's node, read when the view unmounts.
    abandoned.current = open && loginPending && !deviceOnly ? onNode(`/api/runtimes/${loginName}?pending=1`, at) : null;
  });
  useEffect(
    () => () => {
      const path = abandoned.current;
      if (path)
        void fetch(`${base}${path}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          keepalive: true,
        }).catch(() => {});
    },
    [base],
  );
  // Stage 2: focus the first sign-in choice (or the reply box once the form
  // opens), not the dialog's close button.
  const focusKey = `${stage?.stage}:${login?.runtime.name ?? ""}:${!!login?.started}:${!!staged}`;
  // After a frame: the dialog's focus manager moves focus to the popup when
  // the focused Add button goes away, and must not undo this.
  useEffect(() => {
    if (!dialogOpen || stage?.stage !== "login") return;
    const f = requestAnimationFrame(() => {
      const el = body.current?.querySelector<HTMLElement>("[data-login-focus], button:not([disabled])");
      if (el && !el.contains(document.activeElement)) el.focus();
    });
    return () => cancelAnimationFrame(f);
  }, [focusKey, dialogOpen, stage?.stage]);
  const closeDialog = () => {
    const back = opener.current?.isConnected ? opener.current : addButton.current;
    returnTo.current = back;
    setDialogOpen(false);
    if (stage?.stage === "login" && loginPending && loginName) void cancelAdd(loginName);
  };
  const meta = !v
    ? undefined
    : v.stale
      ? v.report_age_seconds === null || v.report_age_seconds === undefined
        ? "no node report yet"
        : `reported ${age(v.report_age_seconds)} ago`
      : "live";
  const showError = rows.some((x) => x.error);
  // An abandoned add's cancel is in flight: its login surface already closed.
  const cancelling = busy?.startsWith("cancel:") && (
    <p role="status" className={styles.muted}>
      Cancelling {display(busy.slice("cancel:".length))}…
    </p>
  );
  const rowActions = (r: RuntimeReport, row: (typeof rows)[number]) => (
    <span className={styles.actions}>
      {row.actions.install && (
        <Button
          {...pressed(!!busy, busy === `install:${r.name}`)}
          onClick={() =>
            act(`install:${r.name}`, async () => {
              await write(base, "POST", onNode(`/api/runtimes/${r.name}/install`, at));
              return `Installing the ${row.tool} CLI on the node; ${r.display_name ?? display(r.name)} updates here.`;
            })
          }
        >
          Install CLI
        </Button>
      )}
      {row.actions.login && (
        <Button
          {...pressed(!!busy || !!login?.busy, !!login?.busy && login.runtime.name === r.name)}
          onClick={(e) => openLogin(r, e.currentTarget)}
        >
          {row.actions.login}
        </Button>
      )}
      {row.actions.check && (
        <Button
          {...pressed(!!busy, busy === `check:${r.name}`)}
          onClick={() =>
            act(`check:${r.name}`, async () => {
              await write(base, "POST", onNode(`/api/runtimes/${r.name}/check`, at));
              return `Checking ${r.display_name ?? display(r.name)}'s login now.`;
            })
          }
        >
          Check
        </Button>
      )}
      {row.actions.retry && (
        <Button
          {...pressed(!!busy, busy === `retry:${r.name}`)}
          onClick={() =>
            act(`retry:${r.name}`, async () => {
              const x = await write<{ note: string; woken: number[] }>(base, "POST", onNode(`/api/runtimes/${r.name}/retry`, at));
              return `${x.note}${x.woken.length ? `; woke ${x.woken.length} held task(s)` : ""}.`;
            })
          }
        >
          Retry
        </Button>
      )}
      {row.actions.upgrade && (
        <Button
          variant="ghost"
          {...pressed(!!busy, busy === `upgrade:${r.name}`)}
          onClick={() =>
            act(`upgrade:${r.name}`, async () => {
              await write(base, "POST", onNode("/api/runtimes/upgrade", at), { runtime: r.name });
              return `Upgrading ${r.display_name ?? display(r.name)}'s CLI within its pinned line; it updates here.`;
            })
          }
        >
          Upgrade
        </Button>
      )}
      {v?.can_set_display_name && !inline && !r.pending && (
        <Button
          variant="ghost"
          disabled={!!busy}
          onClick={(e) => {
            editFrom.current = e.currentTarget;
            setDraft(r.display_name ?? "");
            setEditing(r);
          }}
        >
          Edit name
        </Button>
      )}
      {row.actions.remove && (
        <Button
          variant="ghost"
          disabled={!!busy}
          onClick={(e) => {
            removeFrom.current = e.currentTarget;
            setRemoving(r);
            setRemoveOpen(true);
          }}
        >
          Remove…
        </Button>
      )}
    </span>
  );
  const nameError = draft && !draft.trim()
    ? "Enter a name or leave the field empty."
    : Array.from(draft.trim()).length > 80 ? "Use at most 80 characters." : null;
  const nameDialog = editing && (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) setEditing(null); }}
      title="Edit runtime name"
      description={`The ID stays ${editing.name}${at ? ` on ${at}` : ""}. Leave blank to restore ${display(editing.name)}.`}
      initialFocus={nameInput}
      finalFocus={() => shownTwin(editFrom.current)}
      busy={!!busy}
    >
      <form
        className={styles.steps}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || nameError) return;
          void act(`name:${editing.name}`, async () => {
            await write(base, "POST", onNode(`/api/runtimes/${editing.name}/name`, at), { display_name: draft });
            setEditing(null);
            return draft ? "Display name saved." : "Display name cleared.";
          });
        }}
      >
        <label className={styles.reply}>
          Display name
          <Input ref={nameInput} aria-invalid={!!nameError} value={draft} onChange={(e) => setDraft(e.target.value)} />
        </label>
        {nameError && <Alert>{nameError}</Alert>}
        <span className={styles.muted}>Up to 80 characters. Anyone who can view runtimes can see this name.</span>
        <div className={styles.actions}>
          <Button disabled={!!busy} type="button" onClick={() => setEditing(null)}>Cancel</Button>
          <Button variant="primary" type="submit" busy={!!busy} disabled={!!nameError}>Save</Button>
        </div>
      </form>
    </Dialog>
  );
  const removeDialog = (
    <AlertDialog
      open={removeOpen}
      onOpenChange={setRemoveOpen}
      finalFocus={() => shownTwin(removeFrom.current)}
      title={`Remove ${removing ? removing.display_name ?? display(removing.name) : ""}?`}
      description={`${removing?.display_name ? `Runtime ID ${removing.name}. ` : ""}Deletes its stored credentials on the node; a session that ran on it starts fresh elsewhere. The node refuses while it has live runs.`}
      cancelLabel="Keep"
      confirmLabel={removing?.display_name ? "Remove" : `Remove ${removing ? display(removing.name) : ""}`}
      errorText={errorText}
      onConfirm={async () => {
        const name = removing!.name;
        if (login?.runtime.name === name) setLogin(null);
        try {
          const x = await write<{ note: string }>(base, "DELETE", onNode(`/api/runtimes/${name}`, at));
          const why = x.note ? ` ${x.note[0].toUpperCase()}${x.note.slice(1)}.` : "";
          setNote({ text: `Removed ${removing?.display_name ?? name}.${why}` });
        } finally {
          reload();
        }
      }}
    />
  );
  const list = state?.error && !v ? (
    <Alert>Could not load runtimes: {state.error}</Alert>
  ) : !v ? (
    <Skeleton label="Loading runtimes…" lines={2} />
  ) : v.managed === false ? (
    <EmptyState>
      This node&apos;s runtimes are set up on the machine it runs on, so they are listed and changed there, not here.
    </EmptyState>
  ) : rows.length === 0 ? (
    <EmptyState>No runtime yet. Add one to run tasks and bots.</EmptyState>
  ) : (
    <>
      <div className={styles.table}>
        <Table>
          <thead>
            <tr>
              <Th>Runtime</Th>
              <Th>Tool</Th>
              <Th>State</Th>
              <Th>Quota</Th>
              {showError && <Th>Last error</Th>}
              <Th numeric>Running</Th>
              <Th>Actions</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ report: r, ...row }) => (
              <tr key={r.name} data-runtime={r.name}>
                <Td primary className={styles.runtimeName}>
                  {row.name}
                  {r.display_name && <code className={styles.runtimeId}>{r.name}</code>}
                </Td>
                <Td>{row.tool}</Td>
                <Td>
                  <StatusPill state={pillState(r, row.state)}>{row.state}</StatusPill>
                </Td>
                <Td className={styles.quota}>
                  <QuotaCell bar={row.bar} models={row.models} name={row.name} />
                </Td>
                {showError && <Td className={styles.error}>{row.error ?? "–"}</Td>}
                <Td numeric>{row.running}</Td>
                <Td>{rowActions(r, { report: r, ...row })}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      <ul className={styles.cards} aria-label="Runtime cards">
        {rows.map(({ report: r, ...row }) => (
          <li key={r.name} className={styles.card} data-runtime={r.name}>
            <div className={styles.cardHead}>
              <span className={styles.cardName}>{row.name}</span>
              <StatusPill state={pillState(r, row.state)}>{row.state}</StatusPill>
            </div>
            <span className={styles.cardMeta}>
              {r.display_name && <><code>{r.name}</code> · </>}{row.tool} · {row.running} running
            </span>
            {(row.bar || !!row.models?.length) && <QuotaCell bar={row.bar} models={row.models} name={row.name} />}
            {row.error && <span className={styles.error}>{row.error}</span>}
            {rowActions(r, { report: r, ...row })}
          </li>
        ))}
      </ul>
    </>
  );
  if (inline) {
    return (
      <div className={stats.desk}>
        {canAdd && pick && (
          <div className={styles.toolbar} role="group" aria-label="Add runtime">
            <Select ariaLabel="Tool to add" value={pick.value} options={choices} onChange={setInlinePick} />
            <Button {...pressed(!!busy, busy?.startsWith("add:"))} onClick={() => addInline(pick.value)}>
              Add {pick.display}
            </Button>
          </div>
        )}
        {cancelling}
        {login && (
          <LoginPanel
            key={`${login.runtime.name}:${login.started?.form?.form ?? login.started?.device?.url ?? ""}`}
            base={base}
            login={login}
            pending={loginPending}
            onStart={(m) => startLogin(login.runtime, m)}
            onClose={() => {
              setLogin(null);
              if (loginPending) void cancelAdd(login.runtime.name);
            }}
            onDone={(text) => {
              setLogin(null);
              setNote({ text });
              reload();
            }}
          />
        )}
        <Panel aria-label="Runtimes">
          <PanelHead label="Runtimes" meta={meta} />
          {list}
        </Panel>
        {removeDialog}
      </div>
    );
  }
  // A named node's dialog says which node (a Settings group and the Nodes view, tasks 3644, 3724).
  const onWhich = group ? ` on ${nodeTitle(group.node)}` : node ? ` on ${node}` : "";
  const dialogTitle =
    stage?.stage === "login" ? `Sign in to ${display(stage.name)}${onWhich}` : `Add runtime${onWhich}`;
  const dialogDescription =
    stage?.stage === "login"
      ? loginPending
        ? `${display(stage.name)} is added once this sign-in passes. Cancel add removes it.`
        : "Its secrets go through a sealed form encrypted to the node's key; the server never sees them."
      : "Pick the tool the node runs tasks and bots with. You sign in to it next.";
  const addDialog = (
      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => (next ? setDialogOpen(true) : closeDialog())}
        title={dialogTitle}
        description={dialogDescription}
        busy={adding || sending || !!login?.busy}
        initialFocus={stage?.stage === "pick" ? firstChoice : undefined}
        finalFocus={returnTo}
        onClosed={() => {
          setStage(null);
          setLogin(null);
          setAddError(null);
        }}
        footer={
          stage?.stage === "pick" ? (
            <>
              <Button size="md" disabled={adding} onClick={closeDialog}>
                Cancel
              </Button>
              <Button size="md" variant="primary" busy={adding} disabled={!chosen} onClick={addChosen}>
                {chosen ? `${addError ? "Retry add" : "Add"} ${chosen.display}` : "Add"}
              </Button>
            </>
          ) : stage?.stage === "login" ? (
            <Button size="md" disabled={sending || !!login?.busy} onClick={closeDialog}>
              {loginPending ? "Cancel add" : "Done"}
            </Button>
          ) : undefined
        }
      >
        <div ref={body} className={styles.dialogBody}>
          {stage?.stage === "pick" ? (
            <>
              <div className={styles.choices} role="radiogroup" aria-label="Tool">
                {choices.map((c, i) => {
                  const missing = !!v?.not_installed?.includes(c.value);
                  return (
                    <label key={c.value} className={styles.choice} data-checked={harness === c.value || undefined}>
                      <input
                        ref={i === 0 ? firstChoice : undefined}
                        type="radio"
                        name="runtime-tool"
                        value={c.value}
                        checked={harness === c.value}
                        disabled={adding}
                        onChange={() => {
                          setHarness(c.value);
                          setAddError(null);
                        }}
                      />
                      <span className={styles.choiceName}>{c.display}</span>
                      <span className={styles.choiceNote}>{missing ? "Installs its CLI first" : "CLI ready"}</span>
                    </label>
                  );
                })}
              </div>
              {addError && (
                <Alert>
                  Could not add {chosen?.display ?? "the runtime"}: {addError}
                </Alert>
              )}
            </>
          ) : stage?.stage === "login" ? (
            !login || login.runtime.name !== stage.name ? (
              <Waiting row={staged} name={stage.name} tool={staged?.tool} where={onWhich ? onWhich.slice(4) : "the node"} />
            ) : (
              <LoginBody
                key={`${login.runtime.name}:${login.started?.form?.form ?? login.started?.device?.url ?? ""}`}
                base={base}
                login={login}
                onStart={(m) => startLogin(login.runtime, m)}
                onSending={setSending}
                onDone={(text) => {
                  returnTo.current = opener.current?.isConnected ? opener.current : addButton.current;
                  setDialogOpen(false);
                  setNote({ text });
                  reload();
                }}
              />
            )
          ) : null}
        </div>
      </Dialog>
  );
  if (group) {
    const n = group.node;
    const status = nodeStatus(n);
    const fp = v?.key?.fingerprint ?? null;
    return (
      <section className={styles.group} aria-label={`Runtimes on ${nodeTitle(n)}`} data-runtime-node={n.name}>
        <div className={styles.groupHead}>
          <span className={styles.groupName} title={n.name}>
            {nodeTitle(n)}
          </span>
          <StateBadge tone={status.tone}>{status.word}</StateBadge>
          {group.own && <span className={styles.meta}>this server&apos;s node</span>}
          <span className={styles.groupEnd}>
            {fp && (
              <span className={styles.key} title={`Sealed forms encrypt to this node's key, ${fp}`}>
                Key <code>{shortFingerprint(fp)}</code>
                <CopyButton text={fp} label={`Copy ${nodeTitle(n)}'s key fingerprint`} onCopy={copy} />
              </span>
            )}
            {!offline && meta && <span className={styles.meta}>{meta}</span>}
          </span>
        </div>
        {offline ? (
          <EmptyState>{nodeTitle(n)} is offline: its runtimes are listed and changed once it connects.</EmptyState>
        ) : (
          <>
            {cancelling}
            {list}
          </>
        )}
        {addDialog}
        {nameDialog}
        {removeDialog}
      </section>
    );
  }
  return (
    <Panel aria-label="Runtimes">
      <PanelHead
        label={
          <span id="settings-runtimes" tabIndex={-1}>
            Runtimes
          </span>
        }
      >
        <div className={styles.headActions}>
          {several && (
            <Select
              ariaLabel="Node"
              value={at ?? ""}
              options={nodes.map((n) => ({ value: n.name, label: `Node ${n.name}` }))}
              onChange={setPicked}
            />
          )}
          {meta && <span className={styles.meta}>{meta}</span>}
          {canAdd && (
            <Button ref={addButton} variant="primary" onClick={(e) => openAdd(e.currentTarget)}>
              Add runtime
            </Button>
          )}
        </div>
      </PanelHead>
      <p className={styles.lede}>
        The logins this node runs tasks and bots on. Secrets go through a sealed form encrypted to its key
        {v?.key?.fingerprint ? (
          <>
            {" "}
            (<code>{v.key.fingerprint}</code>)
          </>
        ) : null}
        ; the server never sees them.
      </p>
      {cancelling}
      {list}
      {addDialog}
      {nameDialog}
      {removeDialog}
    </Panel>
  );
}

/**
 * A control in a group that waits on one write at a time: the
 * pressed one is busy (spinner, aria-busy, inert), the others are disabled.
 */
function pressed(waiting: boolean | undefined, mine: boolean | undefined) {
  return mine ? { busy: true } : { disabled: !!waiting };
}

/**
 * A runtime's quota cell: the Goals page's budget bar for the window its
 * harness last reported (share used, when it resets; full and in danger
 * while held), `–` when it reports none (task 3153). Shared with the Node view.
 */
export function QuotaCell({ bar, models, name }: { bar: QuotaBar | null; models?: QuotaBar[]; name: string }) {
  if (!bar && !models?.length) return <>–</>;
  return (
    <div className={styles.meters}>
      {[bar, ...(models ?? [])].map((b) => b && (
        <BudgetBar
          key={b.window}
          name={b.window}
          meter={b.meter}
          suffix={b.suffix ?? undefined}
          label={`${name} quota, ${b.window}`}
          note={b.note ?? undefined}
        />
      ))}
    </div>
  );
}

/**
 * The row's table and card layouts both render (CSS shows one by width), so
 * a resize while a dialog is open hides its opener: focus returns to the
 * same button in the shown layout (`true`: the default, the opener).
 */
function shownTwin(opener: HTMLElement | null): HTMLElement | true {
  if (!opener || opener.getClientRects().length > 0) return true;
  const row = opener.closest("[data-runtime]");
  const name = row?.getAttribute("data-runtime");
  if (!row || name === null || name === undefined) return true;
  for (let at = row.parentElement; at; at = at.parentElement) {
    for (const r of at.querySelectorAll(`[data-runtime="${CSS.escape(name)}"]`)) {
      if (r === row) continue;
      const twin = [...r.querySelectorAll("button")].find(
        (b) => b.textContent === opener.textContent && b.getClientRects().length > 0,
      );
      if (twin) return twin;
    }
  }
  return true;
}
