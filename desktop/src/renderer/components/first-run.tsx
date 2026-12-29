/**
 * The first run: two decisions, which AI account and signing in to it, then
 * the first chat. Axe starts on this Mac behind the first one
 * (main/profile/first-run.ts), so nothing here asks where it runs.
 *
 * Over the window (`FirstRunWindow`) while no profile is set up, and inside
 * the chat card (`embedded`) for a connected server that has no bot yet.
 *
 * One press on an account does the rest in order: wait for this Mac's node,
 * install the account's program (progress), add its runtime and start the
 * sign-in, so the page to open is known by the time the button is pressed.
 * A runtime that is signed in already goes straight to the bot, which is
 * made with a default name; the owner renames it from its chat.
 *
 * Everything is read from live server state, on one node that every call
 * names (`setupNode`): a server with several refuses a call that names none.
 */
import { Button, Input, Select } from "@axe-os/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { runtimeReady, type NewBot, type RuntimesView, type WebLogin } from "../../shared/api-types";
import type { ConnState } from "../../shared/ipc";
import { plainHttpRisk, type ProfilesState } from "../../shared/profiles";
import { complete as allValid, openLoginForm, sealForm, type FormValue, type LoginForm } from "../../shared/sealing";
import { unwrap, useAxe } from "../api";
import { installProblem, signInProblem, startProblem, type Problem } from "../first-run-words";
import { useHubBots, useHubFallback, useHubNodes, useHubRuntimes, useHubTouch } from "../hub-client";
import { useHudStore } from "../hud-store";
import { INITIAL, useConnection } from "../use-connection";
import { SetupNotice } from "./privacy-notice";
import { CLOUD_CONSOLE, PLAIN_HTTP_WARNING, probeMessage } from "./profile-setup";
import { SealedFormFields } from "./sealed-form-fields";
import cards from "./activation-banner.module.css";
import styles from "./first-run.module.css";

/** The first bot's name; a taken one gets `-2`, `-3`… */
export const FIRST_BOT = "scout";

type Account = { harness: string; name: string; sub: string; site?: string };
const ACCOUNTS: readonly Account[] = [
  { harness: "claude-code", name: "Claude", sub: "Your Claude plan or an API key", site: "claude.ai" },
  { harness: "codex", name: "ChatGPT", sub: "Your ChatGPT plan or an API key", site: "openai.com" },
  { harness: "antigravity", name: "Google", sub: "Your Google account", site: "google.com" },
  { harness: "opencode", name: "Another provider", sub: "OpenRouter or any other, with an API key" },
];
/** Shown at once; the others are under More. */
const FIRST_SHOWN = 2;

/** A sign-in page older than this is asked for again when pressed: providers let them lapse. */
const LOGIN_FRESH_MS = 14 * 60_000;
/** With nothing from this Mac's Axe for this long, say so. */
const LATE_MS = 45_000;
/** After Try again, an install failure reported this soon is still the last one's. */
const REPORT_MS = 3000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The node the first run happens on. With several online it is one other
 * than this Mac's (`mine`), such as an Axe Cloud instance's hosted node: its
 * bots answer while the Mac sleeps, and it has the programs.
 */
export function setupNode(online: readonly { name: string }[], mine: string | undefined): string | undefined {
  return (online.find((n) => n.name !== mine) ?? online[0])?.name;
}

/** Why a sign-in did not take, or null: the node reports a new failure since
 * it started (`prior`: the one it had then, by the node's own clock), or the
 * runtime that was there (`seen`) went with it. */
export function signInFailure(view: RuntimesView | undefined, name: string, prior: number | null, seen: boolean): { message?: string } | null {
  const r = view?.runtimes.find((x) => x.name === name);
  if (!view || (r && runtimeReady(r))) return null;
  const f = view.failed_logins[name] ?? r?.last_failure;
  if (f && f.at !== prior) return { message: f.message };
  return seen && !r ? {} : null;
}
/** The failure of `name` known now. */
const failureAt = (view: RuntimesView | undefined, name: string) => (view?.failed_logins[name] ?? view?.runtimes.find((r) => r.name === name)?.last_failure)?.at ?? null;

type How = { method: "device" } | { method: "api_key"; provider?: string };
type Login = { runtime: string; login: WebLogin; form: LoginForm | null; bad: string | null; prior: number | null; at: number; seen: boolean };
/** Where one account's setup stands. `wait`, `install` and `provider` go on when the server's state says so. */
type Flow =
  | { k: "wait" }
  /** `stale`: the last try's failure, still reported until the node says it began again. */
  | { k: "installing"; stale: string | null }
  | { k: "starting" }
  | { k: "provider"; runtime: string }
  | { k: "signin"; in: Login; opened: boolean }
  | { k: "checking"; in: Login }
  | { k: "creating" }
  | { k: "failed"; problem: Problem; log?: boolean };

// ---- the parts of a screen ---------------------------------------------------

/** The app icon's mark (web/app/icon.svg), drawn in the text colour. */
const Mark = () => (
  <svg className={styles.mark} viewBox="60 60 392 392" aria-hidden="true">
    <path
      fill="currentcolor"
      d="M296.39 188.203 Q303.602 180.99 296.39 172.335 Q266.819 136.994 274.752 84.343 Q276.916 64.869 253.836 69.197 Q95.161 95.161 69.197 253.836 Q64.869 276.916 84.343 274.752 Q136.994 266.819 172.335 296.39 Q180.99 303.602 188.203 296.39 L209.84 274.752 Q214.889 269.704 214.889 261.049 L214.889 229.314 Q214.889 214.889 229.314 214.889 L261.049 214.889 Q269.704 214.889 274.752 209.84 Z M215.61 323.797 Q208.398 331.01 215.61 339.665 Q245.181 375.006 237.248 427.657 Q235.084 447.131 258.164 442.803 Q416.839 416.839 442.803 258.164 Q447.131 235.084 427.657 237.248 Q375.006 245.181 339.665 215.61 Q331.01 208.398 323.797 215.61 L302.16 237.248 Q297.111 242.296 297.111 250.951 L297.111 282.686 Q297.111 297.111 282.686 297.111 L250.951 297.111 Q242.296 297.111 237.248 302.16 Z"
    />
  </svg>
);

const Chevron = ({ down = false }: { down?: boolean }) => (
  <svg className={styles.chevron} viewBox="0 0 16 16" aria-hidden="true">
    <path d={down ? "M4 6.5 8 10.5 12 6.5" : "M6.5 4 10.5 8 6.5 12"} />
  </svg>
);

function Choice({ id, name, sub, down, disabled, onClick }: { id: string; name: string; sub: string; down?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={styles.account} data-control="first-run-account" data-account={id} disabled={disabled} onClick={onClick}>
      <span className={styles.accountText}>
        <span className={styles.accountName}>{name}</span>
        <span className={styles.accountSub}>{sub}</span>
      </span>
      <Chevron down={down} />
    </button>
  );
}

type ScreenProps = { step: string; title: string; lead?: ReactNode; embedded: boolean; onBack?: () => void; foot?: ReactNode; children?: ReactNode };

function Screen({ step, title, lead, embedded, onBack, foot, children }: ScreenProps) {
  return (
    <section className={styles.surface} data-testid="first-run" data-step={step} data-embedded={embedded || undefined} aria-label="Set up Axe">
      {onBack && (
        <span className={styles.back}>
          <Button data-control="first-run-back" variant="ghost" size="md" onClick={onBack}>
            ← Back
          </Button>
        </span>
      )}
      <div className={styles.column}>
        <header className={styles.head}>
          <Mark />
          <h1 className={styles.title}>{title}</h1>
          {lead && <p className={styles.lead}>{lead}</p>}
        </header>
        {children}
      </div>
      {foot && <footer className={styles.foot}>{foot}</footer>}
    </section>
  );
}

/** Why it did not work, with the way on under it. */
function Trouble({ problem, onLog, onRetry, busy = false }: { problem: Problem; onLog?: () => void; onRetry: () => void; busy?: boolean }) {
  return (
    <div className={styles.group}>
      <div className={styles.problem} role="alert" data-testid="first-run-problem">
        <strong className={styles.problemTitle}>{problem.title}</strong>
        <p className={styles.problemText}>
          {problem.text}{" "}
          {onLog && (
            <Button data-control="first-run-log" variant="link" onClick={onLog}>
              Show log
            </Button>
          )}
        </p>
        {problem.detail && <p className={styles.problemDetail}>{problem.detail}</p>}
      </div>
      <Button data-control="first-run-retry" variant="primary" size="md" className={styles.wide} busy={busy} onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

const Waiting = ({ children, action, testId }: { children: ReactNode; action?: ReactNode; testId?: string }) => (
  <div className={styles.waiting} role="status" data-wait={testId}>
    <span className={styles.ring} aria-hidden="true" />
    {children}
    {action}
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

const Privacy = () => (
  <div className={styles.privacy}>
    <SetupNotice />
  </div>
);

// ---- the account, then its sign-in -------------------------------------------

export type FirstRunProps = {
  state: ProfilesState;
  /** Inside the chat card, for the server the app is connected to. */
  embedded?: boolean;
  /** Makes the bot and opens its chat; throws what the server said. */
  onCreate: (bot: NewBot) => Promise<void>;
};

export function FirstRun({ state, embedded = false, onCreate }: FirstRunProps) {
  const api = useAxe();
  const conn = useConnection();
  /** Axe somewhere else: the address to begin with, or null. */
  const [elsewhere, setElsewhere] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  /** `node`: where its setup happens, kept through a lost connection. */
  const [picked, setPicked] = useState<{ account: Account; how: How; node?: string } | null>(null);
  /** Bumped by Try again: the account's setup starts over. */
  const [round, setRound] = useState(0);
  const [retrying, setRetrying] = useState(false);

  const a = state.activation;
  const profile = state.profiles.find((p) => p.id === a.activeId);
  const connected = conn.status === "connected";
  const nodes = useHubNodes(connected);
  const online = connected ? (nodes.data ?? []).filter((n) => n.connected) : [];
  const node = picked?.node ?? setupNode(online, profile?.node.enrollment?.name);
  if (picked && !picked.node && node) setPicked({ ...picked, node });
  const there = online.some((n) => n.name === node);
  const runtimes = useHubRuntimes(there, node);
  const view = there ? runtimes.data : undefined;
  const local = !profile || profile.server.mode === "local";
  const start = local && !!profile ? failedStart(state, conn) : null;
  const waitsForNode = !local && connected && !!nodes.data && online.length === 0;

  /** The account's setup from the start, on the node that is there then. */
  const restart = () => {
    setPicked((p) => p && { account: p.account, how: p.how });
    setRound((n) => n + 1);
  };
  const again = async () => {
    setRetrying(true);
    try {
      await (embedded ? api.restartDaemons() : api.startSetup());
      restart();
    } finally {
      setRetrying(false);
    }
  };

  if (elsewhere !== null) return <Elsewhere address={elsewhere} keyStoreOk={state.keyStore !== "unavailable"} onBack={() => setElsewhere(null)} />;

  if (picked && !start)
    return (
      <AccountSetup
        key={`${picked.account.harness} ${picked.how.method} ${round}`}
        account={picked.account}
        how={picked.how}
        view={view}
        node={node}
        where={local ? "this Mac" : (node ?? conn.host)}
        embedded={embedded}
        onHow={(how) => setPicked({ ...picked, how })}
        onRetry={restart}
        onRestart={() => void again()}
        trouble={a.nodeError ?? runtimes.error?.message}
        onBack={() => setPicked(null)}
        onLog={local && profile ? () => void api.revealDir(profile.id, "node", "log") : undefined}
        onCreate={onCreate}
      />
    );

  const missing = (h: string) => !!view && view.harnesses.length > 0 && !view.harnesses.some((x) => x.harness === h);
  const shown = ACCOUNTS.filter((x) => !missing(x.harness));
  const off = !!start || waitsForNode;
  const pick = (account: Account) => {
    if (!embedded && !profile) void api.startSetup();
    setPicked({ account, how: account.site ? { method: "device" } : { method: "api_key" } });
  };
  const signedIn = (h: string) => !!view?.runtimes.some((r) => r.harness === h && runtimeReady(r));
  const foot = embedded ? (
    <>Your bots work on {conn.host}.</>
  ) : a.server === "external" ? (
    <span data-testid="found-axe">
      Using the Axe already running on this Mac.{" "}
      <Button data-control="first-run-elsewhere" variant="link" onClick={() => setElsewhere("")}>
        Change
      </Button>
    </span>
  ) : (
    <Button data-control="first-run-elsewhere" variant="link" onClick={() => setElsewhere("")}>
      Use Axe Cloud or your own server
    </Button>
  );
  return (
    <Screen
      step={start ? "start-failed" : "connect"}
      title="Connect your AI account"
      lead={
        start ? undefined : waitsForNode ? (
          <>No computer is connected to {conn.host} yet. This goes on by itself once one is.</>
        ) : (
          `Axe gives you bots that work on ${local ? "this Mac" : conn.host}, using the AI plan you already have.`
        )
      }
      embedded={embedded}
      foot={foot}
    >
      {start && <Trouble problem={start.problem} busy={retrying || a.phase === "switching"} onRetry={() => void again()} onLog={profile && start.part ? () => void api.revealDir(profile.id, start.part!, "log") : undefined} />}
      {start?.key && (
        <Button data-control="first-run-key" size="md" onClick={() => setElsewhere(conn.serverUrl ?? "")}>
          Enter its API key
        </Button>
      )}
      {waitsForNode && <Waiting testId="node">Waiting for a computer</Waiting>}
      <div className={styles.stack}>
        {(more || off ? shown.slice(0, off ? FIRST_SHOWN : undefined) : shown.slice(0, FIRST_SHOWN)).map((x) => (
          <Choice key={x.harness} id={x.harness} name={x.name} sub={signedIn(x.harness) ? "Signed in" : x.sub} disabled={off} onClick={() => pick(x)} />
        ))}
        {!more && !off && shown.length > FIRST_SHOWN && <Choice id="more" name="More" sub="Google, OpenRouter and others" down onClick={() => setMore(true)} />}
      </div>
    </Screen>
  );
}

/** Why Axe on this Mac is not up, once that is settled. */
function failedStart(state: ProfilesState, conn: ConnState): { problem: Problem; part?: "server" | "node"; key?: true } | null {
  const a = state.activation;
  // Not known yet how the server answers: a refusal is the reason to give, not the node it stopped.
  if (a.phase === "switching" || conn === INITIAL) return null;
  // It answers, and refuses this app: an Axe that was here already.
  if (conn.status === "unauthorized") return { problem: { title: "The Axe on this Mac needs its API key", text: "It was running here already and opens only with a key." }, key: true };
  if (conn.status === "client_too_old" || conn.status === "server_too_old" || conn.status === "use_stable")
    return { problem: { title: "The Axe on this Mac has another version", text: "Update it, then try again.", ...(conn.detail ? { detail: conn.detail } : {}) } };
  if (a.phase === "failed") return { problem: startProblem(a.error), part: "server" };
  if (a.node === "failed") return { problem: startProblem(a.nodeError ?? a.error), part: "node" };
  // Nothing here starts one (no bundled Axe): only one already running would do.
  if (conn.status === "offline" && (a.server === "stopped" || a.server === "unmanaged")) return { problem: startProblem(a.error ?? "nothing answers on this Mac"), part: "server" };
  return null;
}

/** From the press on an account to the bot's chat. */
function AccountSetup({
  account,
  how,
  view,
  node,
  where,
  embedded,
  trouble,
  onHow,
  onRetry,
  onRestart,
  onBack,
  onLog,
  onCreate,
}: {
  account: Account;
  how: How;
  view: RuntimesView | undefined;
  node: string | undefined;
  /** Where the sign-in is kept, as the key note names it. */
  where: string;
  embedded: boolean;
  /** What stands in the way of the node, as far as it is known. */
  trouble: string | undefined;
  onHow: (how: How) => void;
  onRetry: () => void;
  /** Starts Axe here again, then the account's setup. */
  onRestart: () => void;
  onBack: () => void;
  onLog?: () => void;
  onCreate: (bot: NewBot) => Promise<void>;
}) {
  const api = useAxe();
  const touch = useHubTouch();
  const [flow, setFlow] = useState<Flow>({ k: "wait" });
  const [provider, setProvider] = useState<string | null>(null);
  const { harness, name } = account;
  /** The account's other way in: Google has no key, and another provider has nothing else. */
  const other = !account.site || harness === "antigravity" ? null : how.method === "device" ? "key" : "browser";
  const on = node ? { node } : {};
  const reports = view?.runtimes.filter((r) => r.harness === harness) ?? [];
  const login = flow.k === "signin" || flow.k === "checking" ? flow.in : null;
  const current = login ? view?.runtimes.find((r) => r.name === login.runtime) : undefined;
  if (login && current && !login.seen && (flow.k === "signin" || flow.k === "checking")) setFlow({ ...flow, in: { ...login, seen: true } });
  /** The newest sign-in: an older one's late answer is dropped. */
  const newest = useRef(0);
  const [late, setLate] = useState(false);
  const waits = flow.k === "wait" && !view;
  useEffect(() => {
    if (!waits) return;
    const t = setTimeout(() => setLate(true), LATE_MS);
    return () => {
      clearTimeout(t);
      setLate(false);
    };
  }, [waits]);

  const step = async (fn: () => Promise<void>, failed: (e: unknown) => Problem) => {
    try {
      await fn();
    } catch (e) {
      setFlow({ k: "failed", problem: failed(e) });
    }
  };

  const install = () =>
    step(
      async () => {
        const stale = view?.clis[harness]?.error ?? null;
        setFlow({ k: "installing", stale });
        await unwrap(api.hubAction({ type: "installRuntime", harness, ...on }));
        touch("runtimes", { force: true });
        if (stale !== null) setTimeout(() => setFlow((f) => (f.k === "installing" ? { ...f, stale: null } : f)), REPORT_MS);
      },
      (e) => installProblem(message(e), name),
    );

  const add = async () => {
    const r = (await unwrap(api.hubAction({ type: "addRuntime", harness, ...on }))).runtime;
    touch("runtimes", { force: true });
    return r;
  };

  /** Adds (or takes up again) the account's runtime and starts signing in to it; `open`: its page was asked for already. */
  const signIn = (with_: string | null = provider, open = false) => {
    const n = ++newest.current;
    return step(
      async () => {
        setFlow({ k: "starting" });
        const old = reports.find((r) => !runtimeReady(r));
        let runtime = old?.name ?? (await add());
        if (how.method === "api_key" && !account.site && with_ === null) {
          setFlow({ k: "provider", runtime });
          return;
        }
        let prior = old ? failureAt(view, old.name) : null;
        const ask = () => api.hubAction({ type: "loginRuntime", name: runtime, method: how.method, ...(with_ !== null ? { provider: with_ } : {}), ...on });
        let r = await ask();
        // The node dropped the unfinished runtime meanwhile: add it again.
        // The view may still show the dropped one's failure under its name.
        if (!r.ok && (r.status === 404 || /no runtime/.test(r.error))) {
          runtime = await add();
          prior = null;
          r = await ask();
        }
        if (n !== newest.current) return;
        const login = await unwrap(Promise.resolve(r));
        let form: LoginForm | null = null;
        let bad: string | null = null;
        if (login.form) {
          try {
            form = await openLoginForm(login.form.link, login.form.form);
          } catch (e) {
            bad = message(e);
          }
        }
        if (n !== newest.current) return;
        if (how.method === "device" && !login.device?.url) {
          setFlow({ k: "failed", problem: signInProblem(login.device?.output.trim() || "no sign-in page was given", name, "start", other) });
          return;
        }
        if (open && login.device?.url) void api.openExternal(login.device.url);
        setFlow({ k: "signin", in: { runtime, login, form, bad, prior, at: Date.now(), seen: false }, opened: open });
      },
      (e) => signInProblem(message(e), name, "start", other),
    );
  };

  const create = (agent: string) =>
    step(
      async () => {
        setFlow({ k: "creating" });
        await onCreate({ name: FIRST_BOT, agent, identity: "", ...on });
      },
      (e) => ({ title: "Your bot could not be made", text: "Try again in a moment.", detail: message(e) }),
    );

  // What the server's state says to do next; each step sets `flow` first, so it runs once.
  const ready = (current && runtimeReady(current) ? current : flow.k === "wait" ? reports.find(runtimeReady) : undefined)?.name;
  const absent = !!view?.not_installed.includes(harness);
  const next = !view ? null : ready ? "create" : flow.k === "wait" ? (absent ? "install" : "signIn") : flow.k === "installing" && !absent ? "signIn" : null;
  useEffect(() => {
    if (!next) return;
    let live = true;
    void Promise.resolve().then(() => {
      if (!live) return;
      if (next === "create") void create(ready!);
      else if (next === "install") void install();
      else void signIn();
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next, ready]);

  const cli = view?.clis[harness];
  if (flow.k === "installing" && flow.stale !== null && cli?.error !== flow.stale) setFlow({ ...flow, stale: null });
  const refused = login && signInFailure(view, login.runtime, login.prior, login.seen);
  const problem: Problem | null =
    late && waits
      ? { title: "Axe is taking long to start", text: "Try again, or look at the log.", ...(trouble ? { detail: trouble } : {}) }
      : flow.k === "failed"
      ? flow.problem
      : flow.k === "installing" && flow.stale === null && cli?.error && cli.state !== "installing"
        ? installProblem(cli.error, name)
        : refused
          ? signInProblem(refused.message, name, how.method === "api_key" ? "key" : login.form ? "code" : "browser")
          : null;

  const screen = { embedded, onBack };
  const otherWay = other ? (
    <Button data-control="first-run-method" variant="link" onClick={() => onHow({ method: other === "key" ? "api_key" : "device" })}>
      {other === "key" ? "Use an API key instead" : "Sign in with your browser instead"}
    </Button>
  ) : null;
  const otherAccount = (
    <Button data-control="first-run-other" variant="link" onClick={onBack}>
      Choose another account
    </Button>
  );

  if (problem)
    return (
      <Screen {...screen} step="failed" title={flow.k === "checking" || flow.k === "signin" ? `Sign in to ${name}` : `Setting up ${name}`}>
        <Trouble problem={problem} onRetry={flow.k === "wait" ? onRestart : onRetry} onLog={flow.k === "installing" || flow.k === "wait" ? onLog : undefined} />
        <div className={styles.row}>
          {flow.k !== "installing" && otherWay}
          {otherAccount}
        </div>
      </Screen>
    );

  if (flow.k === "creating")
    return (
      <Screen {...screen} onBack={undefined} step="creating" title="You are signed in">
        <Waiting testId="creating">Getting your bot ready</Waiting>
      </Screen>
    );

  if (flow.k === "wait" || flow.k === "installing") {
    const percent = cli?.state === "installing" ? cli.percent : undefined;
    return (
      <Screen {...screen} step={flow.k} title={`Setting up ${name}`} lead={`Axe adds what it needs to work with ${name}. This happens once, then you sign in.`}>
        {flow.k === "wait" ? (
          <Waiting testId="starting">Starting Axe on {where}</Waiting>
        ) : percent !== undefined ? (
          <Meter percent={percent} label={`Setting up ${name}`} />
        ) : (
          <Waiting testId="installing">Downloading. This can take a minute.</Waiting>
        )}
      </Screen>
    );
  }

  if (how.method === "api_key") {
    const list = reports.flatMap((r) => r.login_providers).filter((p, i, all) => all.findIndex((x) => x.id === p.id) === i);
    return (
      <Screen {...screen} step="key" title={account.site ? `Use a ${name} API key` : "Use an API key"} lead={account.site ? `Usage is billed to your ${name} API account.` : "Pick the provider, then paste a key from your account there."}>
        <div className={styles.group}>
          {!account.site &&
            (list.length > 0 ? (
              <Select
                ariaLabel="Provider"
                className={styles.select}
                value={provider ?? ""}
                options={[...(provider === null ? [{ value: "", label: "Choose a provider" }] : []), ...list.map((p) => ({ value: p.id, label: p.label }))]}
                onChange={(p) => {
                  if (!p) return;
                  setProvider(p);
                  void signIn(p);
                }}
              />
            ) : (
              <Waiting testId="providers">Reading the providers</Waiting>
            ))}
          {flow.k === "signin" && (
            <LoginFields
              key={flow.in.login.form?.form}
              in={flow.in}
              submit="Connect"
              note={where === "this Mac" ? "Your key stays on this Mac." : `Your key is locked on this Mac and only ${where} can open it.`}
              onSent={() => setFlow({ k: "checking", in: flow.in })}
              onRestart={() => void signIn()}
            />
          )}
          {flow.k === "starting" && <Waiting testId="signin">One moment</Waiting>}
          {flow.k === "checking" && <Waiting testId="checking">Checking the key</Waiting>}
          <Privacy />
        </div>
        <div className={styles.row}>{otherWay}</div>
      </Screen>
    );
  }

  if (flow.k === "checking")
    return (
      <Screen {...screen} step="checking" title={`Sign in to ${name}`}>
        <Waiting testId="checking">Checking with {name}</Waiting>
      </Screen>
    );

  if (flow.k === "signin" && flow.opened) {
    const { login } = flow.in;
    const reopen = (
      <Button data-control="first-run-open" variant="link" onClick={() => (Date.now() - flow.in.at > LOGIN_FRESH_MS ? void signIn(null, true) : login.device?.url && void api.openExternal(login.device.url))}>
        Open the browser again
      </Button>
    );
    return login.form ? (
      <Screen {...screen} step="code" title="Finish in your browser" lead={`Sign in to ${name} there. It then shows a code: paste it here.`}>
        <div className={styles.group}>
          <LoginFields key={login.form.form} in={flow.in} code={name} submit="Finish signing in" onSent={() => setFlow({ k: "checking", in: flow.in })} onRestart={() => void signIn(null, true)} />
          <Privacy />
        </div>
        <Waiting testId="code" action={reopen}>
          Waiting for the code
        </Waiting>
      </Screen>
    ) : (
      <Screen {...screen} step="device" title="Finish in your browser" lead={`Sign in to ${name} there${login.device?.code ? " and enter this code" : ""}. Axe continues on its own.`}>
        <div className={styles.group}>
          {login.device?.code && <DeviceCode code={login.device.code} />}
          <Privacy />
        </div>
        <Waiting testId="browser" action={reopen}>
          Waiting for your browser
        </Waiting>
      </Screen>
    );
  }

  return (
    <SignInButton
      {...screen}
      name={name}
      site={account.site ?? ""}
      login={flow.k === "signin" ? flow.in : null}
      other={otherWay}
      onOpen={(l) => {
        if (Date.now() - l.at > LOGIN_FRESH_MS) return void signIn(null, true);
        void api.openExternal(l.login.device!.url!);
        setFlow({ k: "signin", in: l, opened: true });
      }}
    />
  );
}

/** The one button; a press before the page is known counts, and opens it once it is. */
function SignInButton({ name, site, login, other, embedded, onBack, onOpen }: { name: string; site: string; login: Login | null; other: ReactNode; embedded: boolean; onBack: () => void; onOpen: (l: Login) => void }) {
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked || !login) return;
    let live = true;
    void Promise.resolve().then(() => live && onOpen(login));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, login]);
  return (
    <Screen embedded={embedded} onBack={onBack} step="signin" title={`Sign in to ${name}`} lead={`Your browser opens ${site}. Come back here when you are done.`}>
      <div className={styles.group}>
        <Button data-control="first-run-signin" data-ready={!!login || undefined} variant="primary" size="md" className={styles.wide} busy={asked} onClick={() => setAsked(true)}>
          Sign in with your browser
        </Button>
        <Privacy />
      </div>
      <div className={styles.row}>{other}</div>
    </Screen>
  );
}

function DeviceCode({ code }: { code: string }) {
  const api = useAxe();
  const [copied, setCopied] = useState(false);
  return (
    <div className={styles.code}>
      <code className={styles.codeText} data-testid="device-code">
        {code}
      </code>
      <Button
        data-control="first-run-copy"
        size="md"
        onClick={() =>
          void api.copyText(code).then(
            (r) => r.ok && setCopied(true),
            () => {},
          )
        }
      >
        {copied ? "Copied" : "Copy code"}
      </Button>
    </div>
  );
}

/** A sign-in's fields, checked as typed and sealed here to the node's key. `code`: the browser's code goes in the only one. */
function LoginFields({ in: l, code, submit, note, onSent, onRestart }: { in: Login; code?: string; submit: string; note?: string; onSent: () => void; onRestart: () => void }) {
  const api = useAxe();
  const touch = useHubTouch();
  const [values, setValues] = useState<Record<string, FormValue>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = l.login.form?.form;
  const form = l.form;
  if (!form || !id) return <Trouble problem={{ title: "This sign-in could not be verified", text: "Nothing was sent. Try again.", ...(l.bad ? { detail: l.bad } : {}) }} onRetry={onRestart} />;
  const fields = form.spec.fields;
  const send = async () => {
    if (busy || !allValid(fields, values)) return;
    setBusy(true);
    setError(null);
    try {
      const sealed = await sealForm(form, values);
      const done = await unwrap(api.hubAction({ type: "submitForm", formId: id, sealed }));
      if (done.error) throw new Error(done.error);
      setValues({});
      touch("runtimes", { force: true });
      onSent();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  if (error) return <Trouble problem={{ title: "That could not be sent", text: "Try again to get a new sign-in.", detail: error }} onRetry={onRestart} />;
  return (
    <form
      className={styles.group}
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
      {note && (
        <p className={styles.sub} data-testid="sealed-note">
          {note}
        </p>
      )}
      <Button data-control="first-run-send" type="submit" variant="primary" size="md" className={styles.wide} busy={busy} disabled={!allValid(fields, values)}>
        {submit}
      </Button>
    </form>
  );
}

// ---- Axe somewhere else ------------------------------------------------------

function Elsewhere({ address, keyStoreOk, onBack }: { address: string; keyStoreOk: boolean; onBack: () => void }) {
  const api = useAxe();
  const [url, setUrl] = useState(address);
  const [apiKey, setApiKey] = useState("");
  const [node, setNode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const probe = await unwrap(api.testConnection({ url, apiKey: apiKey || undefined }));
      if (probe.status !== "connected") return setError(probeMessage(probe));
      await unwrap(api.createProfile({ server: { mode: "remote", url, apiKey: apiKey || undefined }, node: { enabled: node } }, true));
      setApiKey("");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen embedded={false} onBack={onBack} step="elsewhere" title="Use Axe somewhere else" lead="Your bots then work there, even while this Mac sleeps.">
      <section className={styles.side}>
        <div>
          <h2 className={styles.sectionTitle}>Axe Cloud</h2>
          <p className={styles.sub}>Open it, then click Connect Axe Desktop.</p>
        </div>
        <Button data-control="first-run-cloud" size="md" onClick={() => void api.openExternal(CLOUD_CONSOLE)}>
          Open Axe Cloud
        </Button>
      </section>
      <form
        className={styles.section}
        aria-label="Your own server"
        onSubmit={(e) => {
          e.preventDefault();
          void connect();
        }}
      >
        <h2 className={styles.sectionTitle}>Your own server</h2>
        <label className={styles.field}>
          Address
          <Input type="url" aria-label="Address" required placeholder="https://axe.example.com" value={url} onChange={(e) => setUrl(e.target.value)} autoComplete="off" spellCheck={false} />
          {plainHttpRisk(url) && (
            <span className={styles.sub} role="note">
              {PLAIN_HTTP_WARNING}
            </span>
          )}
        </label>
        <label className={styles.field}>
          API key
          <Input type="password" aria-label="API key" placeholder="Paste your API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" spellCheck={false} disabled={!keyStoreOk} />
          {!keyStoreOk && <span className={styles.sub}>This Mac has no safe place for a key, so it cannot be saved.</span>}
        </label>
        {error && (
          <p className={styles.problem} role="alert">
            {error}
          </p>
        )}
        <div className={styles.side}>
          <label className={styles.waiting}>
            <input type="checkbox" checked={node} onChange={(e) => setNode(e.target.checked)} />
            Let its bots use this Mac too
          </label>
          <Button data-control="first-run-connect" type="submit" variant="primary" size="md" busy={busy}>
            Connect
          </Button>
        </div>
      </form>
    </Screen>
  );
}

// ---- over the window ---------------------------------------------------------

/** Makes the bot under the first free name of `name`, `name-2`, …, and returns it. */
export async function createFree(api: ReturnType<typeof useAxe>, bot: NewBot): Promise<string> {
  for (let n = 1; ; n++) {
    const name = n === 1 ? bot.name : `${bot.name}-${n}`;
    const r = await api.hubAction({ type: "createBot", bot: { ...bot, name } });
    if (r.ok) return r.value.name;
    if (n >= 20 || !(r.status === 409 || /already exists/i.test(r.error))) await unwrap(Promise.resolve(r));
  }
}

/** The first run over the window; `onFound`: the Axe already on this Mac has bots, so its setup is done. */
export function FirstRunWindow({ state, onFound }: { state: ProfilesState; onFound: () => void }) {
  const api = useAxe();
  const store = useHudStore();
  const conn = useConnection();
  useHubFallback();
  const profile = state.profiles.find((p) => p.id === state.activation.activeId && p.setup);
  const [creating, setCreating] = useState(false);
  const bots = useHubBots(!!profile && conn.status === "connected");
  const done = !creating && !!profile && !!bots.data?.some((b) => !b.archived);
  const id = profile?.id;
  const external = state.activation.server === "external";
  useEffect(() => {
    if (!done || !id) return;
    if (external) onFound();
    void api.finishSetup(id);
  }, [api, done, id, external, onFound]);
  const create = async (bot: NewBot) => {
    setCreating(true);
    try {
      // Its bots may not be read yet: with one there, none is made.
      if ((await unwrap(api.listBots())).some((b) => !b.archived)) return;
      const name = await createFree(api, bot);
      const chat = (await unwrap(api.hubAction({ type: "pairChat", bot: name }))).id;
      store.getState().setChat(chat);
      store.getState().focusComposer(chat);
      if (id) await unwrap(api.finishSetup(id));
    } finally {
      setCreating(false);
    }
  };
  return <FirstRun state={state} onCreate={create} />;
}

/** The Axe that was already on this Mac is in use: said once, with the way to another. */
export function FoundAxe({ onChange, onClose }: { onChange: () => void; onClose: () => void }) {
  return (
    <div className={cards.notice} role="status" data-testid="found-axe-card">
      <strong className={cards.calmTitle}>Using the Axe already running on this Mac</strong>
      <span className={cards.detail}>Its bots and chats are here. To use another Axe as well, add it as a profile.</span>
      <div className={cards.foot}>
        <button data-control="found-axe-change" type="button" className={cards.action} onClick={onChange}>
          Change
        </button>
        <button data-control="found-axe-ok" type="button" className={cards.primary} onClick={onClose}>
          OK
        </button>
      </div>
    </div>
  );
}
