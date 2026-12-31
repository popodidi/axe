/**
 * Signing a runtime in, one component for the first run and Settings: it
 * installs the program when it is missing, adds the runtime, then either
 * walks through the provider's own page (its code typed there, or the code it
 * shows pasted here) or takes a key or token.
 *
 * What is typed is sealed here to the node's key, whose fingerprint is shown;
 * a key that changed since the last login must be accepted first. Values live
 * in the fields' component only: sent, failed or closed, they are gone.
 *
 * `useRuntimeLogin` holds where it stands, `RuntimeLogin` draws it. A parent
 * starts over by giving the hook's component a new `key`.
 */
import { shortFingerprint } from "@axe-os/client-core/runtimes";
import { noRoute } from "@axe-os/data-hub";
import { Button, Select } from "@axe-os/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { runtimeReady, type LoginProvider, type RuntimesView, type WebLogin } from "../../shared/api-types";
import { complete as allValid, keyTrust, openLoginForm, sealForm, trustKey, type FormValue, type OpenedForm } from "../../shared/sealing";
import { ApiError, unwrap, useAxe } from "../api";
import { installProblem, signInProblem, type Problem } from "../first-run-words";
import { useHubTouch } from "../hub-client";
import { SealedFormFields } from "./sealed-form-fields";
import styles from "./runtime-login.module.css";

/** A sign-in page older than this is asked for again: providers let them lapse. */
const LOGIN_FRESH_MS = 14 * 60_000;
/** After Try again, an install failure reported this soon is still the last one's. */
const REPORT_MS = 3000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The provider's page, or a key or token pasted here. */
export type LoginHow = { method: "device" } | { method: "api_key" | "token"; provider?: string };
type Login = {
  runtime: string;
  login: WebLogin;
  form: OpenedForm | null;
  /** Why its form does not hold. */
  bad: string | null;
  /** The node's key before this one, until the owner accepts the change. */
  changed: string | null;
  prior: number | null;
  at: number;
  seen: boolean;
};
/** Where it stands. `wait`, `installing` and `provider` go on when the server's state says so. */
type Flow =
  | { k: "wait" }
  /** `stale`: the last try's failure, still reported until the node says it began again. */
  | { k: "installing"; stale: string | null }
  | { k: "starting" }
  /** The runtime is there; its way in is not known yet. */
  | { k: "added" }
  | { k: "provider"; runtime: string }
  | { k: "signin"; in: Login; opened: boolean }
  | { k: "checking"; in: Login }
  | { k: "done" }
  | { k: "failed"; problem: Problem };

/** Why a sign-in did not take, or null: the node reports a new failure since
 * it started (`prior`: the one it had then, by the node's own clock), or the
 * runtime that was there (`seen`) went with it. `again`: a runtime that
 * worked all along, so that it is ready says nothing. */
export function signInFailure(view: RuntimesView | undefined, name: string, prior: number | null, seen: boolean, again = false): { message?: string } | null {
  const r = view?.runtimes.find((x) => x.name === name);
  if (!view || (!again && r && runtimeReady(r))) return null;
  const f = view.failed_logins[name] ?? (again ? undefined : r?.last_failure);
  if (f && f.at !== prior) return { message: f.message };
  return seen && !r ? {} : null;
}
/** The failure of `name` known now. */
const failureAt = (view: RuntimesView | undefined, name: string) => (view?.failed_logins[name] ?? view?.runtimes.find((r) => r.name === name)?.last_failure)?.at ?? null;

/** What a refusal means before it is about this account: no permission, or a server without it. */
function refusal(e: unknown): Problem | null {
  if (!(e instanceof ApiError)) return null;
  if (e.status === 403) return { title: "You are not allowed to do this", text: "The key this app signed in with does not cover it.", detail: e.message };
  if (e.status === 501 || noRoute({ status: e.status, error: e.message })) return { title: "This Axe is too old for that", text: "Update it, then try again." };
  return null;
}

export type RuntimeLoginOptions = {
  harness: string;
  /** What it is called in the words: `Claude`, or a runtime's name. */
  account: string;
  /** The runtime to sign in to; none: one is added. */
  runtime: string | undefined;
  /** A runtime of the account that works already: nothing to do. */
  signedIn?: string;
  /** Adds the runtime again when the node dropped it: only one made for this sign-in. */
  adds: boolean;
  /** It works now and gets another login: nothing reports when that one is in use. */
  again?: boolean;
  view: RuntimesView | undefined;
  node: string | undefined;
  /** The way in; null until the runtime says which it takes. */
  how: LoginHow | null;
  /** A key for one of several providers: which one is asked first. */
  asksProvider: boolean;
  /** The account's other way in, for the words of a failure. */
  other: "key" | "browser" | null;
  /** No connection: nothing is started or sent. */
  offline?: boolean;
  onAdded?: (name: string) => void;
  onReady: (name: string) => void;
  /** The server refused the change: no permission (403), or it does not have it. */
  onRefused?: (r: { status: number; error: string }, type: "installRuntime" | "addRuntime" | "loginRuntime") => void;
};

export function useRuntimeLogin({ harness, account, runtime: given, signedIn, adds, again = false, view, node, how, asksProvider, other, offline = false, onAdded, onReady, onRefused }: RuntimeLoginOptions) {
  const api = useAxe();
  const touch = useHubTouch();
  const [flow, setFlow] = useState<Flow>({ k: "wait" });
  const [provider, setProvider] = useState<string | null>(how && how.method !== "device" ? (how.provider ?? null) : null);
  const on = node ? { node } : {};
  const login = flow.k === "signin" || flow.k === "checking" ? flow.in : null;
  const current = login ? view?.runtimes.find((r) => r.name === login.runtime) : undefined;
  if (login && current && !login.seen && (flow.k === "signin" || flow.k === "checking")) setFlow({ ...flow, in: { ...login, seen: true } });
  /** The newest sign-in: an older one's late answer is dropped, also after the view closed. */
  const newest = useRef(0);
  useEffect(
    () => () => {
      newest.current++;
    },
    [],
  );

  /** The action on its way, for the words of a refusal. */
  const doing = useRef<"installRuntime" | "addRuntime" | "loginRuntime">("loginRuntime");
  const step = async (fn: () => Promise<void>, failed: (e: unknown) => Problem) => {
    try {
      await fn();
    } catch (e) {
      if (refusal(e)) onRefused?.({ status: (e as ApiError).status, error: message(e) }, doing.current);
      setFlow({ k: "failed", problem: refusal(e) ?? failed(e) });
    }
  };

  const install = () =>
    step(
      async () => {
        const stale = view?.clis[harness]?.error ?? null;
        setFlow({ k: "installing", stale });
        doing.current = "installRuntime";
        await unwrap(api.hubAction({ type: "installRuntime", harness, ...on }));
        touch("runtimes", { force: true });
        if (stale !== null) setTimeout(() => setFlow((f) => (f.k === "installing" ? { ...f, stale: null } : f)), REPORT_MS);
      },
      (e) => installProblem(message(e), account),
    );

  const add = async () => {
    doing.current = "addRuntime";
    const r = (await unwrap(api.hubAction({ type: "addRuntime", harness, ...on }))).runtime;
    touch("runtimes", { force: true });
    onAdded?.(r);
    return r;
  };

  /** Starts signing in, on a runtime added first when there is none; `open`: its page was asked for already. */
  const signIn = (with_: string | null = provider, open = false) => {
    const n = ++newest.current;
    return step(
      async () => {
        setFlow({ k: "starting" });
        // The one of this sign-in, on a new try.
        const old = login?.runtime ?? given;
        let runtime = old ?? (await add());
        // Closed, or another server's window by now: nothing more is sent.
        if (n !== newest.current) return;
        doing.current = "loginRuntime";
        if (!how) {
          setFlow({ k: "added" });
          return;
        }
        if (how.method !== "device" && asksProvider && with_ === null) {
          setFlow({ k: "provider", runtime });
          return;
        }
        let prior = old ? failureAt(view, old) : null;
        const ask = () => api.hubAction({ type: "loginRuntime", name: runtime, method: how.method, ...(with_ !== null ? { provider: with_ } : {}), ...on });
        let r = await ask();
        // The node dropped the unfinished runtime meanwhile: add it again.
        // The view may still show the dropped one's failure under its name.
        if (adds && !r.ok && !noRoute(r) && (r.status === 404 || /no runtime/.test(r.error))) {
          if (n !== newest.current) return;
          runtime = await add();
          if (n !== newest.current) return;
          doing.current = "loginRuntime";
          prior = null;
          r = await ask();
        }
        if (n !== newest.current) return;
        const started = await unwrap(Promise.resolve(r));
        let form: OpenedForm | null = null;
        let bad: string | null = null;
        let changed: string | null = null;
        if (started.form) {
          try {
            form = await openLoginForm(started.form.link, started.form.form);
            const known = keyTrust(form.spec.dispatcher, form.fingerprint);
            changed = known === "new" || known === "same" ? null : known;
          } catch (e) {
            bad = message(e);
          }
        }
        if (n !== newest.current) return;
        if (how.method === "device" && !started.device?.url) {
          setFlow({ k: "failed", problem: signInProblem(started.device?.output.trim() || "no sign-in page was given", account, "start", other) });
          return;
        }
        const opened = open && !bad;
        if (opened && started.device?.url) void api.openExternal(started.device.url);
        setFlow({ k: "signin", in: { runtime, login: started, form, bad, changed, prior, at: Date.now(), seen: false }, opened });
      },
      (e) => signInProblem(message(e), account, "start", other),
    );
  };

  // What the server's state says to do next; each step sets `flow` first, so it runs once.
  const ready = !again && current && runtimeReady(current) ? current.name : flow.k === "wait" ? signedIn : undefined;
  const absent = !!view?.not_installed.includes(harness);
  const next = !view || offline ? null : ready ? "ready" : flow.k === "wait" ? (absent ? "install" : "signIn") : (flow.k === "installing" && !absent) || (flow.k === "added" && how) ? "signIn" : null;
  useEffect(() => {
    if (!next) return;
    let live = true;
    void Promise.resolve().then(() => {
      if (!live) return;
      if (next === "ready") {
        setFlow({ k: "done" });
        onReady(ready!);
      } else if (next === "install") void install();
      else void signIn();
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next, ready]);

  const cli = view?.clis[harness];
  if (flow.k === "installing" && flow.stale !== null && cli?.error !== flow.stale) setFlow({ ...flow, stale: null });
  const refused = login && signInFailure(view, login.runtime, login.prior, login.seen, again);
  const problem: Problem | null =
    flow.k === "failed"
      ? flow.problem
      : flow.k === "installing" && flow.stale === null && cli?.error && cli.state !== "installing"
        ? installProblem(cli.error, account)
        : refused
          ? signInProblem(refused.message, account, how?.method !== "device" ? "key" : login.form ? "code" : "browser")
          : login?.bad
            ? { title: "This sign-in could not be verified", text: "Nothing was sent. Try again.", detail: login.bad }
            : null;

  return {
    phase: flow.k,
    problem,
    login,
    opened: flow.k === "signin" && flow.opened,
    account,
    how,
    again,
    offline,
    asksProvider,
    provider,
    /** What the download has reached, once its size is known. */
    percent: cli?.state === "installing" ? cli.percent : undefined,
    /** The providers a key can be for. */
    providers: (view?.runtimes.filter((r) => r.harness === harness) ?? []).flatMap((r) => r.login_providers).filter((p, i, all) => all.findIndex((x) => x.id === p.id) === i) as LoginProvider[],
    pickProvider: (id: string) => {
      setProvider(id);
      void signIn(id);
    },
    /** A new sign-in in place of the one shown. */
    renew: (open = false) => void signIn(provider, open),
    open: () => {
      if (!login?.login.device?.url) return;
      if (Date.now() - login.at > LOGIN_FRESH_MS) return void signIn(provider, true);
      void api.openExternal(login.login.device.url);
      setFlow({ k: "signin", in: login, opened: true });
    },
    acceptKey: () => {
      if (flow.k !== "signin" || !login?.form) return;
      trustKey(login.form.spec.dispatcher, login.form.fingerprint);
      setFlow({ ...flow, in: { ...login, changed: null } });
    },
    sent: () => login && setFlow({ k: "checking", in: login }),
  };
}
export type RuntimeLoginState = ReturnType<typeof useRuntimeLogin>;

// ---- its parts ---------------------------------------------------------------

/** Why it did not work, with the way on under it. */
export function Trouble({ problem, onLog, onRetry, busy = false, disabled = false }: { problem: Problem; onLog?: () => void; onRetry: () => void; busy?: boolean; disabled?: boolean }) {
  return (
    <div className={styles.group}>
      <div className={styles.problem} role="alert" data-testid="login-problem">
        <strong className={styles.problemTitle}>{problem.title}</strong>
        <p className={styles.problemText}>
          {problem.text}{" "}
          {onLog && (
            <Button data-control="login-log" variant="link" onClick={onLog}>
              Show log
            </Button>
          )}
        </p>
        {problem.detail && <p className={styles.problemDetail}>{problem.detail}</p>}
      </div>
      <Button data-control="login-retry" variant="primary" size="md" className={styles.main} busy={busy} disabled={disabled} onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

export const Waiting = ({ children, testId }: { children: ReactNode; testId?: string }) => (
  <div className={styles.waiting} role="status" data-wait={testId}>
    <span className={styles.ring} aria-hidden="true" />
    <span>{children}</span>
  </div>
);

function Meter({ percent, label }: { percent: number; label: string }) {
  return (
    <div className={styles.group} data-wait="installing">
      <div className={styles.meter} role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <svg className={styles.meterFill} viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
          <rect width={percent} height="4" fill="currentcolor" />
        </svg>
      </div>
      <div className={styles.meterText}>
        <span>{percent < 100 ? "Downloading" : "Almost ready"}</span>
        <span>{percent}%</span>
      </div>
    </div>
  );
}

/** A numbered line of the sign-in: what to do, and the control for it. */
function Step({ n, text, children }: { n: number; text: ReactNode; children?: ReactNode }) {
  return (
    <li className={styles.step}>
      <span className={styles.number} aria-hidden="true">
        {n}
      </span>
      <div className={styles.stepBody}>
        <p className={styles.stepText}>{text}</p>
        {children}
      </div>
    </li>
  );
}

function DeviceCode({ code }: { code: string }) {
  const api = useAxe();
  const [copied, setCopied] = useState(false);
  return (
    <div className={styles.code} data-sealed-form="">
      <code className={styles.codeText} data-testid="device-code">
        {code}
      </code>
      <Button
        data-control="login-copy"
        aria-label="Copy the code"
        onClick={() =>
          void api.copyText(code).then(
            (r) => r.ok && setCopied(true),
            () => {},
          )
        }
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

/** The fields of a sign-in, checked as typed and sealed here to the node's key. `code`: whose page shows the one asked for. */
function LoginFields({ l, code, submit, where }: { l: RuntimeLoginState; code?: string; submit: string; where: string }) {
  const api = useAxe();
  const touch = useHubTouch();
  const [values, setValues] = useState<Record<string, FormValue>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const at = l.login;
  const form = at?.form;
  const id = at?.login.form?.form;
  if (!at || !form || !id) return null;
  const fields = form.spec.fields;
  const key = shortFingerprint(form.fingerprint) ?? form.fingerprint;
  const ok = !l.offline && at.changed === null && allValid(fields, values);
  const send = async () => {
    if (busy || !ok) return;
    setBusy(true);
    setError(null);
    try {
      const sealed = await sealForm(form, values);
      const done = await unwrap(api.hubAction({ type: "submitForm", formId: id, sealed }));
      if (done.error) throw new Error(done.error);
      setValues({});
      touch("runtimes", { force: true });
      l.sent();
    } catch (e) {
      // Nothing typed outlives a failed send: the form is used up with it.
      setValues({});
      setError(message(e));
      setBusy(false);
    }
  };
  if (error) return <Trouble problem={{ title: "That could not be sent", text: "Try again to get a new sign-in.", detail: error }} disabled={l.offline} onRetry={() => l.renew()} />;
  if (at.changed !== null)
    return (
      <div className={styles.changed} role="alert" data-testid="login-key-changed">
        <strong className={styles.problemTitle}>The key of {where} changed</strong>
        <p className={styles.problemText}>
          It was {shortFingerprint(at.changed) ?? at.changed}, now it is {key}. That is right if it was set up again. If not, do not send anything.
        </p>
        <Button data-control="login-accept-key" onClick={l.acceptKey}>
          Use the new key
        </Button>
      </div>
    );
  return (
    <form
      className={styles.group}
      // A bot's screenshot has it blacked out, also with the key shown.
      data-sealed-form=""
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <SealedFormFields
        fields={fields}
        values={values}
        onChange={(k, v) => setValues((x) => ({ ...x, [k]: v ?? "" }))}
        labelOf={code ? () => `Code from ${code}` : undefined}
        placeholderOf={code ? () => "Paste the code" : undefined}
        masked={() => !code}
        multiline={false}
      />
      <Button data-control="login-send" type="submit" variant="primary" size="md" className={styles.main} busy={busy} disabled={!ok}>
        {submit}
      </Button>
      <p className={styles.note} data-testid="sealed-note">
        Locked on this Mac so only {where === "this Mac" ? "Axe here" : where} can open it. Key <code title={form.fingerprint}>{key}</code>
      </p>
    </form>
  );
}

/** The sign-in through the provider's page, on one card. */
function PageSteps({ l, where }: { l: RuntimeLoginState; where: string }) {
  const [asked, setAsked] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const at = l.login;
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  // A press before the page is known counts, and opens it once it is.
  const { open } = l;
  useEffect(() => {
    if (!asked || !at) return;
    let live = true;
    void Promise.resolve().then(() => {
      if (!live) return;
      setAsked(false);
      open();
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, at]);
  const left = at ? Math.ceil((at.at + LOGIN_FRESH_MS - Math.max(now, at.at)) / 60_000) : null;
  const code = at?.login.device?.code;
  const late = left !== null && left <= 0;
  return (
    <ol className={styles.steps} data-opened={l.opened || undefined}>
      <Step n={1} text="Open the sign-in page in your browser.">
        <div>
          <Button data-control="login-open" data-ready={!!at || undefined} variant={l.opened ? "secondary" : "primary"} busy={asked} disabled={l.offline} onClick={() => setAsked(true)}>
            {l.opened ? "Open it again ↗" : "Open sign-in page ↗"}
          </Button>
        </div>
      </Step>
      {!at ? (
        <Step n={2} text="Sign in there.">
          <Waiting testId="signin">Getting the sign-in ready</Waiting>
        </Step>
      ) : late ? (
        <Step n={2} text="This sign-in ran out.">
          <div>
            <Button data-control="login-renew" disabled={l.offline} onClick={() => l.renew()}>
              Get a new one
            </Button>
          </div>
        </Step>
      ) : at.form ? (
        <>
          <Step n={2} text={`Sign in to ${l.account} there. It then shows a code.`} />
          <Step n={3} text="Come back and paste the code here.">
            <LoginFields key={at.login.form?.form} l={l} code={l.account} submit="Finish signing in" where={where} />
          </Step>
        </>
      ) : (
        <>
          <Step n={2} text={code ? "Type this code there." : "Sign in there."}>
            {code && <DeviceCode code={code} />}
          </Step>
          {l.again ? (
            <Step n={3} text="Then you are done. The new login is checked by itself." />
          ) : (
            <Step n={3} text="Come back. This page finishes by itself.">
              <p className={styles.note} role="status" data-wait="browser">
                Waiting for the sign-in… {left} min left
              </p>
            </Step>
          )}
        </>
      )}
    </ol>
  );
}

/** The sign-in as it stands. `where`: the machine it is kept on, `this Mac` for this one. `onRetry` starts over. */
export function RuntimeLogin({ l, where, onRetry, onLog, onDone }: { l: RuntimeLoginState; where: string; onRetry: () => void; onLog?: () => void; onDone?: () => void }) {
  // A form that did not hold only needs a new one: the provider picked stays.
  if (l.problem) return <Trouble problem={l.problem} disabled={l.offline} onRetry={l.login?.bad ? () => l.renew() : onRetry} onLog={l.phase === "installing" ? onLog : undefined} />;
  switch (l.phase) {
    case "failed":
    case "done":
      return null;
    case "added":
      return <Waiting testId="signin">One moment</Waiting>;
    case "wait":
      return <Waiting testId="starting">{l.offline ? "Waiting for the connection" : "One moment"}</Waiting>;
    case "installing":
      return l.percent !== undefined ? <Meter percent={l.percent} label={`Setting up ${l.account}`} /> : <Waiting testId="installing">Downloading. This can take a minute.</Waiting>;
    case "checking":
      return l.again ? (
        <div className={styles.group}>
          <p className={styles.stepText} role="status">
            Sent. The new login is checked now; if it does not work, this page says so.
          </p>
          <div>
            <Button data-control="login-done" onClick={onDone}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <Waiting testId="checking">{l.how?.method === "device" ? `Checking with ${l.account}` : "Checking the key"}</Waiting>
      );
  }
  if (l.how?.method === "device") return <PageSteps l={l} where={where} />;
  return (
    <div className={styles.group}>
      {l.asksProvider &&
        (l.providers.length > 0 ? (
          <Select
            ariaLabel="Provider"
            className={styles.select}
            value={l.provider ?? ""}
            options={[...(l.provider === null ? [{ value: "", label: "Choose a provider" }] : []), ...l.providers.map((p) => ({ value: p.id, label: p.label }))]}
            onChange={(p) => {
              if (p && !l.offline) l.pickProvider(p);
            }}
          />
        ) : (
          <Waiting testId="providers">Reading the providers</Waiting>
        ))}
      {l.phase === "signin" && l.login && <LoginFields key={l.login.login.form?.form} l={l} submit="Connect" where={where} />}
      {l.phase === "starting" && <Waiting testId="signin">One moment</Waiting>}
    </div>
  );
}
