"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  addChoices,
  display,
  managedRows,
  methodLabel,
  providerLabel,
  sealedFor,
  type RuntimeLogin,
  type RuntimeReport,
  type RuntimesView,
  type WebLogin,
  type QuotaBar,
} from "../../lib/runtimes";
import { getJson } from "../../lib/store";
import { portalWrite } from "../../lib/portal-write";
import { age } from "../../lib/node";
import {
  Alert,
  AlertDialog,
  Button,
  EmptyState,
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
import stats from "./stats.module.css";
import styles from "./runtimes.module.css";

/** How often the view refetches: logins and installs finish on the node. */
const REFRESH_MS = 5000;

const write = portalWrite;

function useRuntimes(base: string) {
  const [state, setState] = useState<{ data?: RuntimesView; error?: string } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<RuntimesView>(`${base}/api/runtimes`, { signal: c.signal })
        .then((data) => setState({ data }))
        .catch((e) => {
          if (!c.signal.aborted) setState((s) => ({ data: s?.data, error: String(e) }));
        });
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, tick]);
  return { state, reload: useCallback(() => setTick((n) => n + 1), []) };
}

/**
 * A login in the portal: choose a method or a provider, then open the link
 * or form it gives. `others`: Claude's providers shown after its own methods.
 */
type Login = { runtime: RuntimeReport; started?: WebLogin; busy?: boolean; via?: RuntimeLogin; others?: boolean };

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
  const [reply, setReply] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [others, setOthers] = useState(!!login.others);
  const r = login.runtime;
  const s = login.started;
  const form = s?.form;
  const methods = r.logins ?? [];
  const providers = r.login_providers ?? [];
  // Per provider (OpenCode, Pi): the providers are its logins. Otherwise
  // (Claude) they are one more choice that replaces its own login.
  const perProvider = methods.length === 0;
  const provider = providers.find((p) => p.id === login.via?.provider);
  const send = async () => {
    if (!form) return;
    const sealed = sealedFor(reply, form.form);
    if (!sealed) {
      setError(`Paste the whole reply the form page made: it starts with sealed.v1.${form.form.slice(0, 8)}…`);
      return;
    }
    setSending(true);
    setError(null);
    try {
      const v = await write<{ state: string; error?: string | null }>(
        base,
        "POST",
        `/api/forms/${form.form}/submit`,
        { sealed },
      );
      if (v.error) setError(v.error);
      else onDone(`Sent to the node (${v.state}). ${r.name} is checked next; its state updates here.`);
    } catch (e) {
      setError(String(e));
    } finally {
      setSending(false);
    }
  };
  return (
    <Panel aria-label={`Log in ${r.name}`} className={styles.login}>
      <PanelHead label={`Log in ${r.name}`}>
        <Button variant="ghost" onClick={onClose}>
          {pending ? "Cancel" : "Close"}
        </Button>
      </PanelHead>
      {pending && (
        <p className={styles.muted}>
          {display(r.name)} is added once this login passes. Cancel removes it.
        </p>
      )}
      {!s ? (
        <div className={styles.steps}>
          {methods.length > 0 && (
            <div className={styles.methods} role="group" aria-label="Login method">
              {methods.map((m) => (
                <Button key={m.method} disabled={login.busy} onClick={() => onStart(m)}>
                  {methodLabel(m)}
                </Button>
              ))}
              {providers.length > 0 && !others && (
                <Button variant="ghost" onClick={() => setOthers(true)}>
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
                    disabled={login.busy}
                    onClick={() => onStart({ method: "api_key", label: "API key", provider: p.id })}
                  >
                    {providerLabel(p)}
                  </Button>
                ))}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className={styles.steps}>
          {provider && (
            <p>
              {provider.custom
                ? "Give the server's base URL and its API key in the form."
                : `Paste your ${provider.label} API key in the form.`}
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
          {form && (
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
                  onChange={(e) => setReply(e.target.value)}
                />
              </label>
              <div>
                <Button variant="primary" disabled={sending || !reply.trim()} onClick={send}>
                  Send to node
                </Button>
              </div>
            </>
          )}
          {!form && s.device && (
            <p className={styles.muted}>The runtime turns ok here once the sign-in completes.</p>
          )}
        </div>
      )}
      {error && <Alert>{error}</Alert>}
    </Panel>
  );
}

/**
 * The node's runtimes and their management (design §3.3, task 2993): add a
 * runtime of any harness the server lists (task 3015), install its CLI, log
 * in or re-login (a method, or a provider's API key; a sealed form
 * encrypted to the node's key, or a device sign-in link), check,
 * retry and remove, without Telegram. Each action is a portal write.
 * `inline`: the same actions without the view's header, as a step inside
 * another surface (the New Bot dialog, progressive setup, task 2996).
 */
export function Runtimes({
  base,
  inline = false,
}: {
  base: string;
  /** Only the add control and the table (the New bot form); otherwise the
   * Runtimes section of Settings (task 3031). */
  inline?: boolean;
}) {
  const { state, reload } = useRuntimes(base);
  // Outcomes go to the app-wide toast stack (errors assertively).
  const toast = useToast();
  const setNote = useCallback(
    (n: { text: string; error?: boolean } | null) => {
      if (n) toast.show(n.error ? "error" : "success", n.text);
    },
    [toast],
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [login, setLogin] = useState<Login | null>(null);
  // The runtime the remove dialog names; kept while the dialog closes.
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  const v = state?.data;
  const rows = v ? managedRows(v) : [];
  const act = async (key: string, run: () => Promise<string>) => {
    setBusy(key);
    try {
      setNote({ text: await run() });
    } catch (e) {
      setNote({ text: String(e), error: true });
    } finally {
      setBusy(null);
      reload();
    }
  };
  const choices = v ? addChoices(v) : [];
  const [harness, setHarness] = useState("");
  const pick = choices.find((c) => c.value === harness) ?? choices[0];
  const add = (harness: string) =>
    act(`add:${harness}`, async () => {
      const r = await write<{ runtime: string }>(base, "POST", "/api/runtimes", { harness });
      setAdded(r.runtime);
      return `Added ${r.runtime}. Log it in to start using it.`;
    });
  const startLogin = async (r: RuntimeReport, m: RuntimeLogin) => {
    const others = !!m.provider && (r.logins ?? []).length > 0;
    setLogin({ runtime: r, busy: true, others });
    try {
      const started = await write<WebLogin>(base, "POST", `/api/runtimes/${r.name}/login`, {
        method: m.method,
        ...(m.provider ? { provider: m.provider } : {}),
        via: "web",
      });
      setLogin({ runtime: r, started, via: m });
    } catch (e) {
      setLogin({ runtime: r, others });
      setNote({ text: String(e), error: true });
    }
  };
  const openLogin = (r: RuntimeReport) => {
    const methods = r.logins ?? [];
    if (methods.length === 1 && !(r.login_providers ?? []).length) void startLogin(r, methods[0]);
    else setLogin({ runtime: r });
  };
  // A runtime just added opens its login (the choice of method or
  // provider) once the node reports it: derived state, set while rendering.
  const fresh = added ? rows.find((x) => x.report.name === added) : undefined;
  if (fresh) {
    setAdded(null);
    if (fresh.actions.login && !login) setLogin({ runtime: fresh.report });
  }
  // An add the owner abandons leaves no runtime (task 3017): the login
  // panel of a runtime still waiting for its first login cancels the add
  // when closed. The server keeps a runtime whose login passed meanwhile.
  const loginPending =
    !!login && !!(rows.find((x) => x.report.name === login.runtime.name)?.report ?? login.runtime).pending;
  const cancelAdd = (name: string) =>
    act(`cancel:${name}`, async () => {
      await write(base, "DELETE", `/api/runtimes/${name}?pending=1`);
      return `Cancelled: ${display(name)} was not added.`;
    });
  // The same when the panel goes away with its surface (the New Bot dialog
  // closed, another view opened) before a login was sent. A device login
  // with no form may still finish on its own: the node removes that one if
  // it does not.
  const abandoned = useRef<string | null>(null);
  useEffect(() => {
    const deviceOnly = !!login?.started?.device && !login?.started?.form;
    abandoned.current = loginPending && !deviceOnly ? login!.runtime.name : null;
  });
  useEffect(
    () => () => {
      const name = abandoned.current;
      if (name)
        void fetch(`${base}/api/runtimes/${name}?pending=1`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          keepalive: true,
        }).catch(() => {});
    },
    [base],
  );
  const meta = !v
    ? undefined
    : v.stale
      ? v.report_age_seconds === null || v.report_age_seconds === undefined
        ? "no node report yet"
        : `reported ${age(v.report_age_seconds)} ago`
      : "live";
  // One add control: the harnesses the server adds, then Add.
  const addButtons = v?.managed && pick && (
    <div className={styles.toolbar} role="group" aria-label="Add runtime">
      <Select ariaLabel="Tool to add" value={pick.value} options={choices} onChange={setHarness} />
      <Button disabled={!!busy} onClick={() => add(pick.value)}>
        Add {pick.display}
      </Button>
    </div>
  );
  return (
    <div className={inline ? undefined : stats.desk}>
      {inline ? addButtons : (
      <Panel aria-label="Runtimes scope" className={stats.header}>
        <div className={stats.titleRow}>
          <div>
            <h2 id="settings-runtimes" tabIndex={-1}>
              Runtimes
            </h2>
            <p className={stats.lede}>
              The logins the node runs tasks and bots on. Secrets go through a sealed form encrypted to the node&apos;s
              key
              {v?.key?.fingerprint ? (
                <>
                  {" "}
                  (<code>{v.key.fingerprint}</code>)
                </>
              ) : null}
              ; the server never sees them.
            </p>
          </div>
        </div>
        {addButtons}
      </Panel>
      )}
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
        {state?.error && !v ? (
          <Alert>Could not load runtimes: {state.error}</Alert>
        ) : !v ? (
          <Skeleton label="Loading runtimes…" lines={2} />
        ) : v.managed === false ? (
          <EmptyState>
            This node has no runtime registry ([runtimes] dir), so its runtimes are its [agents.*] entries.
          </EmptyState>
        ) : rows.length === 0 ? (
          <EmptyState>No runtime yet. Add one to run tasks and bots.</EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Runtime</Th>
                <Th>Tool</Th>
                <Th>State</Th>
                <Th>Quota</Th>
                <Th>Last error</Th>
                <Th numeric>Running</Th>
                <Th>Actions</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ report: r, ...row }) => (
                <tr key={r.name} data-runtime={r.name}>
                  <Td primary>{row.name}</Td>
                  <Td>{row.tool}</Td>
                  <Td>{row.attention ? <strong>{row.state}</strong> : row.state}</Td>
                  <Td className={styles.quota}>
                    <QuotaCell bar={row.bar} name={row.name} />
                  </Td>
                  <Td className={styles.error}>{row.error ?? "–"}</Td>
                  <Td numeric>{row.running}</Td>
                  <Td>
                      <span className={styles.actions}>
                        {row.actions.install && (
                          <Button
                            disabled={!!busy}
                            onClick={() =>
                              act(`install:${r.name}`, async () => {
                                await write(base, "POST", `/api/runtimes/${r.name}/install`);
                                return `Installing the ${row.tool} CLI on the node; ${r.name} updates here.`;
                              })
                            }
                          >
                            Install CLI
                          </Button>
                        )}
                        {row.actions.login && (
                          <Button disabled={!!busy || login?.busy} onClick={() => openLogin(r)}>
                            {row.actions.login}
                          </Button>
                        )}
                        {row.actions.check && (
                          <Button
                            disabled={!!busy}
                            onClick={() =>
                              act(`check:${r.name}`, async () => {
                                await write(base, "POST", `/api/runtimes/${r.name}/check`);
                                return `Checking ${r.name}'s login now.`;
                              })
                            }
                          >
                            Check
                          </Button>
                        )}
                        {row.actions.retry && (
                          <Button
                            disabled={!!busy}
                            onClick={() =>
                              act(`retry:${r.name}`, async () => {
                                const x = await write<{ note: string; woken: number[] }>(
                                  base,
                                  "POST",
                                  `/api/runtimes/${r.name}/retry`,
                                );
                                return `${x.note}${x.woken.length ? `; woke ${x.woken.length} held task(s)` : ""}.`;
                              })
                            }
                          >
                            Retry
                          </Button>
                        )}
                        {row.actions.remove && (
                          <Button variant="ghost" disabled={!!busy} onClick={() => {
                              setRemoving(r.name);
                              setRemoveOpen(true);
                            }}>
                            Remove…
                          </Button>
                        )}
                      </span>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
      <AlertDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title={`Remove ${removing ? display(removing) : ""}?`}
        description="Deletes its stored credentials on the node; a session that ran on it starts fresh elsewhere. The node refuses while it has live runs."
        cancelLabel="Keep"
        confirmLabel={`Remove ${removing ? display(removing) : ""}`}
        onConfirm={async () => {
          const name = removing!;
          if (login?.runtime.name === name) setLogin(null);
          try {
            const x = await write<{ note: string }>(base, "DELETE", `/api/runtimes/${name}`);
            const why = x.note ? ` ${x.note[0].toUpperCase()}${x.note.slice(1)}.` : "";
            setNote({ text: `Removed ${name}.${why}` });
          } finally {
            reload();
          }
        }}
      />
    </div>
  );
}

/**
 * A runtime's quota cell: the Goals page's budget bar for the window its
 * harness last reported (share used, when it resets; full and in danger
 * while held), `–` when it reports none (task 3153). Shared with the Node view.
 */
export function QuotaCell({ bar, name }: { bar: QuotaBar | null; name: string }) {
  if (!bar) return <>–</>;
  return (
    <BudgetBar
      name={bar.window}
      meter={bar.meter}
      suffix={bar.suffix ?? undefined}
      label={`${name} quota, ${bar.window}`}
      note={bar.note ?? undefined}
    />
  );
}
