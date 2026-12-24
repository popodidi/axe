/**
 * First-run onboarding inside the HUD card (the In-HUD Adaptive Checklist):
 * shown when the server has no chat and no bot. Every step is derived from
 * live server state, reread as the change feed names it, so quitting
 * midway or finishing a step in the Portal never desyncs it:
 *
 * - no node online: a calm waiting card. On this Mac (a local profile) the
 *   node is starting, or failed with its reason, Retry and View Logs; on a
 *   remote server it waits for one to connect. It moves on by itself.
 * - a node, no ready runtime: Step 1, sign in to a runtime
 *   (`RuntimeStep`).
 * - a ready runtime: Step 2, the first bot (`FirstBotStep`); creating it
 *   opens its chat, and the HUD leaves onboarding.
 *
 * A two-step strip (Runtime → First bot) shows once a node is online.
 *
 * Both steps happen on one node, which Desktop picks and names on every
 * call (`setupNode`): a server with several refuses one that names none.
 */
import { Alert, Button, Input, Select } from "@axe-os/ui";
import { useEffect, useId, useState, type ReactNode } from "react";
import { botNameProblem, runtimeReady, type Harness, type LoginMethod, type LoginProvider, type NewBot, type RuntimeReport, type RuntimesView, type WebLogin } from "../../shared/api-types";
import { ApiError, unwrap, useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import { useHubNodes, useHubRuntimes, useHubTouch } from "../hub-client";
import { useProfiles } from "../profiles";
import { complete as allValid, openLoginForm, sealForm, type FormValue, type LoginForm } from "../../shared/sealing";
import { SetupNotice } from "./privacy-notice";
import { SealedFormFields } from "./sealed-form-fields";
import styles from "./onboarding.module.css";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The card: header, the step strip, the step's body and a footer line. */
function Card({
  title,
  actions,
  step,
  status,
  children,
}: {
  title: string;
  actions?: ReactNode;
  /** 1 or 2: the strip and "Step n of 2"; none before a node is online. */
  step?: 1 | 2;
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={styles.card} data-testid="onboarding" data-step={step ?? 0} aria-label="Set up">
      <header className={styles.header}>
        <span className={styles.headerTitle}>Set up</span>
        <div className={styles.headerRight}>{actions}</div>
      </header>
      <div className={styles.body}>
        {step && (
          <ol className={styles.strip} aria-label="Setup steps">
            {(["Runtime", "First bot"] as const).map((label, i) => (
              <li key={label} className={styles.stripStep} data-state={i + 1 < step ? "done" : i + 1 === step ? "current" : "next"} aria-current={i + 1 === step ? "step" : undefined}>
                <span className={styles.stripNum} aria-hidden="true">
                  {i + 1}
                </span>
                {label}
              </li>
            ))}
          </ol>
        )}
        <h2 className={styles.title}>{title}</h2>
        {children}
      </div>
      <footer className={styles.footer}>
        <span role="status" data-testid="onboarding-status">
          {status}
        </span>
        {step && <span>Step {step} of 2</span>}
      </footer>
    </section>
  );
}

/**
 * The node first-run setup happens on. With several online it is one other
 * than this Mac's (`mine`), such as an Axe Cloud instance's hosted node: its
 * bots answer while the Mac sleeps, and it has the CLIs.
 */
export function setupNode(online: readonly { name: string }[], mine: string | undefined): string | undefined {
  return (online.find((n) => n.name !== mine) ?? online[0])?.name;
}

export function Onboarding({ actions, onCreate }: { actions?: ReactNode; onCreate: (bot: NewBot) => Promise<void> }) {
  const nodes = useHubNodes(true);
  const online = (nodes.data ?? []).filter((n) => n.connected);
  const state = useProfiles();
  const mine = state?.profiles.find((p) => p.id === state.activation.activeId)?.node.enrollment?.name;
  const node = setupNode(online, mine);
  const runtimes = useHubRuntimes(online.length > 0, node);
  const view = runtimes.data;
  const ready = view?.runtimes.find(runtimeReady) ?? null;

  if (nodes.isError && !nodes.data)
    return (
      <Card title="Could not reach the server" actions={actions}>
        <Alert>{message(nodes.error)}</Alert>
        <div className={styles.row}>
          <Button onClick={() => void nodes.refetch()}>Retry</Button>
        </div>
      </Card>
    );
  if (!nodes.data)
    return (
      <Card title="Checking this server…" actions={actions}>
        <p className={styles.lead}>Looking for its nodes and runtimes.</p>
      </Card>
    );
  if (online.length === 0) return <WaitingForNode actions={actions} />;
  if (!view)
    return (
      <Card title="Checking runtimes…" actions={actions} step={1}>
        {runtimes.isError ? (
          <>
            <Alert>{message(runtimes.error)}</Alert>
            <div className={styles.row}>
              <Button onClick={() => void runtimes.refetch()}>Retry</Button>
            </div>
          </>
        ) : (
          <p className={styles.lead}>Reading the node&apos;s runtimes.</p>
        )}
      </Card>
    );
  const where = { node, several: online.length > 1 };
  if (!ready) return <RuntimeStep key={node} view={view} where={where} actions={actions} />;
  return <FirstBotStep key={node} view={view} where={where} actions={actions} onCreate={onCreate} />;
}

/** The node a step is on, and whether the server has others. */
type Where = { node?: string; several: boolean };

/** States (a) and (b): no node online yet. Node setup itself comes later. */
function WaitingForNode({ actions }: { actions?: ReactNode }) {
  const api = useAxe();
  const state = useProfiles();
  const a = state?.activation;
  const profile = state?.profiles.find((p) => p.id === a?.activeId);
  const local = profile?.server.mode === "local" && profile.node.enabled;
  const [busy, setBusy] = useState(false);
  if (local && a?.node === "failed")
    return (
      <Card title="The local node did not start" actions={actions} status="Waiting for a node">
        <Alert>{a.error ?? "The node on this Mac stopped."}</Alert>
        <div className={styles.row}>
          <Button
            variant="primary"
            busy={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.restartDaemons();
              } finally {
                setBusy(false);
              }
            }}
          >
            Retry
          </Button>
          <Button variant="ghost" onClick={() => profile && void api.revealDir(profile.id, "node")}>
            View Logs
          </Button>
        </div>
      </Card>
    );
  return (
    <Card title={local ? "Starting the local node on this Mac…" : "No node is online on this server yet"} actions={actions} status="Checking every few seconds">
      <div className={styles.waiting} data-testid="waiting-for-node" data-where={local ? "local" : "remote"}>
        <span className={styles.ring} aria-hidden="true" />
        <p className={styles.lead}>
          {local
            ? "Desktop continues on its own once it is online."
            : "Waiting for a node to connect before setting up a runtime and bot. Desktop continues on its own once one is online."}
        </p>
      </div>
    </Card>
  );
}

// ---- Step 2: the first bot ---------------------------------------------------

/** Why `POST /api/bots` refused, in the card's words (never the server's
 * command hints): a taken name stays on the name field; a node that went
 * away offers Retry (and the gate shows again once no node is online). */
export type CreateProblem = { kind: "taken" } | { kind: "offline" | "nodes" | "other"; text: string };

export function createProblem(status: number, error: string): CreateProblem {
  if (status === 409 || /already exists/i.test(error)) return { kind: "taken" };
  if (/this server has \d+ nodes|name the one the bot lives on/i.test(error))
    return { kind: "nodes", text: "This server has more than one node. Create the first bot in the Portal for now; it shows up here to chat with." };
  if (status === 0 || status >= 500 || /no node|reported its runtimes|start the node|offline|not connected|node \S+ is \w+:/i.test(error))
    return { kind: "offline", text: "The node went offline before the bot was created. Retry once it is back." };
  // The server's reason up to its first hint (a parenthesis, `;` or a command).
  const plain = error.split(/`| \(|;/)[0].replace(/[\s:,.]+$/, "");
  return { kind: "other", text: `Could not create the bot: ${plain || "the server refused it"}.` };
}

const ROLE_HINT = "Chief of staff — coordinates tasks and answers questions";

/**
 * Step 2 (State c2): a node is online, a runtime is ready, no bot yet. The
 * name comes pre-filled (`cos`), the runtime is the ready one (a dropdown
 * only with several), the role is optional, and there is no node picker:
 * the bot lives on the node step 1 signed in. **Create & Start Chatting** hands
 * the bot to `onCreate`, which creates it, pairs (`POST /api/chats/pair`)
 * and opens the chat with the composer focused.
 */
export function FirstBotStep({ view, where, actions, onCreate }: { view: RuntimesView; where: Where; actions?: ReactNode; onCreate: (bot: NewBot) => Promise<void> }) {
  const touch = useHubTouch();
  const id = useId();
  const ready = view.runtimes.filter(runtimeReady);
  const [name, setName] = useState("cos");
  const [role, setRole] = useState("");
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  /** A name the server said is taken. */
  const [taken, setTaken] = useState<string | null>(null);
  const [error, setError] = useState<Exclude<CreateProblem, { kind: "taken" }> | null>(null);
  const runtime = ready.find((r) => r.name === picked) ?? ready[0];
  const problem = botNameProblem(name) ?? (taken === name ? `A bot named ${name} already exists. Pick another name.` : null);

  const create = async () => {
    if (problem || !runtime || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate({ name, agent: runtime.name, identity: role.trim(), ...(where.node ? { node: where.node } : {}) });
    } catch (e) {
      const p = e instanceof ApiError ? createProblem(e.status, e.message) : createProblem(0, message(e));
      if (p.kind === "taken") setTaken(name);
      else setError(p);
      // A node that went away shows as the waiting gate on the next read.
      touch("nodes", { force: true });
      touch("runtimes", { force: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Create your first bot" actions={actions} step={2} status={runtime ? `${runtime.name} is ready` : undefined}>
      <p className={styles.lead}>A bot is who you chat with. Name it, and start chatting.</p>
      <form
        className={styles.fields}
        aria-label="First bot"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <label className={styles.field}>
          <span className={styles.label}>Name</span>
          <Input
            aria-label="Name"
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${id}-name-problem` : undefined}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            data-testid="bot-name"
          />
          {problem && (
            <span id={`${id}-name-problem`} className={styles.problem} data-testid="name-problem">
              {problem}
            </span>
          )}
        </label>
        {ready.length > 1 ? (
          <div className={styles.field}>
            <span className={styles.label}>Runtime</span>
            <Select
              ariaLabel="Runtime"
              value={runtime?.name ?? ""}
              options={ready.map((r) => ({ value: r.name, label: `${displayOf(view, r.harness)} · ${r.name}` }))}
              onChange={setPicked}
            />
          </div>
        ) : (
          runtime && (
            <div className={styles.field}>
              <span className={styles.label}>Runtime</span>
              <span className={styles.badge} data-testid="runtime-badge">
                {displayOf(view, runtime.harness)} <code className={styles.chip}>{runtime.name}</code>
              </span>
            </div>
          )
        )}
        <label className={styles.field}>
          <span className={styles.label}>Role (optional)</span>
          <Input aria-label="Role (optional)" placeholder={ROLE_HINT} value={role} onChange={(e) => setRole(e.target.value)} autoComplete="off" />
        </label>
        {where.several && (
          <p className={styles.hint}>
            It runs on <code className={styles.chip}>{where.node}</code>.
          </p>
        )}
        {error && <Alert>{error.text}</Alert>}
        <div className={styles.row}>
          <Button type="submit" variant="primary" size="md" busy={busy} disabled={!!problem || !runtime}>
            {error?.kind === "offline" ? "Retry" : "Create & Start Chatting"}
          </Button>
          {error?.kind === "nodes" && <OpenPortal />}
        </div>
        <SetupNotice />
      </form>
    </Card>
  );
}

function OpenPortal() {
  const api = useAxe();
  const links = useLinkDispatch();
  return (
    <Button
      variant="ghost"
      onClick={() => {
        if (links) void links.openControlPlane();
        else void api.openPortal();
      }}
    >
      Open Portal
    </Button>
  );
}

// ---- Step 1: sign in to a runtime -------------------------------------------

/** A way to log in: one of the runtime's methods, or a provider's API key. */
type How = { method: string; provider?: string; label: string };

const hows = (r: RuntimeReport): How[] => [
  ...r.logins.map((m: LoginMethod) => ({ method: m.method, label: cap(m.label) })),
  ...r.login_providers.map((p: LoginProvider) => ({ method: "api_key", provider: p.id, label: p.custom ? `${p.label}…` : `${p.label} API key` })),
];

type Stage =
  | { k: "pick" }
  | { k: "install"; harness: string }
  | { k: "method"; harness: string; runtime: string }
  | { k: "signin"; harness: string; runtime: string; how: How; login: WebLogin; form: LoginForm | null; bad: string | null; prior: number | null }
  | { k: "checking"; harness: string; runtime: string; how: How; prior: number | null };

const displayOf = (view: RuntimesView, harness: string) => view.harnesses.find((h) => h.harness === harness)?.display ?? cap(harness);

/** A sign-in that did not take: the node recorded a new login failure
 * since it started (`prior`: the failure it had then), compared by the
 * node's own timestamp, so no clock skew matters. */
const failedSince = (r: RuntimeReport | undefined, prior: number | null) =>
  !!r && !runtimeReady(r) && !!r.last_failure && r.last_failure.at !== prior;

export function RuntimeStep({ view, where, actions }: { view: RuntimesView; where: Where; actions?: ReactNode }) {
  const api = useAxe();
  const touch = useHubTouch();
  const id = useId();
  const on = where.node ? { node: where.node } : {};
  // Resume: a runtime added earlier and not signed in yet is picked again.
  const unfinished = view.runtimes.find((r) => !runtimeReady(r));
  const [picked, setPicked] = useState<string>(unfinished?.harness ?? view.harnesses[0]?.harness ?? "");
  const [stage, setStage] = useState<Stage>({ k: "pick" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = () => touch("runtimes", { force: true });
  const report = (name: string) => view.runtimes.find((r) => r.name === name);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  /** Adds (or reuses) the harness's runtime, then shows its sign-in choices. */
  const addFor = async (harness: string) => {
    const existing = view.runtimes.find((r) => r.harness === harness && !runtimeReady(r));
    const runtime = existing?.name ?? (await unwrap(api.hubAction({ type: "addRuntime", harness, ...on }))).runtime;
    refresh();
    setStage({ k: "method", harness, runtime });
  };

  const choose = (harness: string) =>
    run(async () => {
      if (view.not_installed.includes(harness)) {
        await unwrap(api.hubAction({ type: "installRuntime", harness, ...on }));
        refresh();
        setStage({ k: "install", harness });
        return;
      }
      await addFor(harness);
    });

  const start = (harness: string, runtime: string, how: How) =>
    run(async () => {
      let name = runtime;
      let readded = false;
      let r = await api.hubAction({ type: "loginRuntime", name, method: how.method, ...(how.provider !== undefined ? { provider: how.provider } : {}), ...on });
      // The node dropped the unfinished runtime meanwhile ("the node reports
      // no runtime …"): add it again.
      if (!r.ok && (r.status === 404 || /no runtime/.test(r.error))) {
        name = (await unwrap(api.hubAction({ type: "addRuntime", harness, ...on }))).runtime;
        readded = true;
        refresh();
        r = await api.hubAction({ type: "loginRuntime", name, method: how.method, ...(how.provider !== undefined ? { provider: how.provider } : {}), ...on });
      }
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
      // A runtime added again has no failure yet: the view may still show
      // the dropped one under the same name, whose failure is not this one's.
      const prior = readded ? null : (view.runtimes.find((x) => x.name === name)?.last_failure?.at ?? null);
      setStage({ k: "signin", harness, runtime: name, how, login, form, bad, prior });
    });

  // The CLI install finished on the node: add the runtime.
  const installing = stage.k === "install" ? stage.harness : null;
  const installDone = installing !== null && !view.not_installed.includes(installing);
  const installError = installing ? view.clis[installing]?.error ?? null : null;
  useEffect(() => {
    if (!installDone || !installing) return;
    // The poll saw it: continue from a callback, once per finished install.
    let live = true;
    void Promise.resolve().then(() => {
      if (live) void run(() => addFor(installing));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installDone, installing]);

  // One way to sign in: start it without asking.
  const methodRuntime = stage.k === "method" ? report(stage.runtime) : undefined;
  const only = methodRuntime && hows(methodRuntime).length === 1 ? hows(methodRuntime)[0] : null;
  useEffect(() => {
    if (stage.k !== "method" || !only || busy || error) return;
    // On reaching the method stage (the node may report the runtime a poll
    // later), once nothing else is in flight.
    const { harness, runtime } = stage;
    let live = true;
    void Promise.resolve().then(() => {
      if (live) void start(harness, runtime, only);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage.k, stage.k === "method" ? stage.runtime : null, only?.method, only?.provider, busy, error]);

  const back = (
    <Button variant="link" onClick={() => (refresh(), setStage({ k: "pick" }), setError(null))}>
      Back to runtimes
    </Button>
  );

  if (stage.k === "pick") {
    return (
      <Card title="Sign in to a runtime" actions={actions} step={1}>
        <p className={styles.lead}>Pick the agent your bots run on. You sign in once{where.several ? <> on <code className={styles.chip}>{where.node}</code></> : " on this server"}.</p>
        <div className={styles.choices} role="radiogroup" aria-label="Runtime">
          {view.harnesses.map((h: Harness) => (
            <label key={h.harness} className={styles.choice} data-checked={picked === h.harness || undefined}>
              <input type="radio" name={`${id}-harness`} value={h.harness} checked={picked === h.harness} onChange={() => setPicked(h.harness)} />
              <span className={styles.choiceTitle}>{h.display}</span>
              <span className={styles.choiceSub}>{view.not_installed.includes(h.harness) ? "Installs its CLI first" : "Ready to sign in"}</span>
            </label>
          ))}
        </div>
        {error && <Alert>{error}</Alert>}
        <div className={styles.row}>
          <Button variant="primary" size="md" busy={busy} disabled={!picked} onClick={() => void choose(picked)}>
            Continue
          </Button>
        </div>
      </Card>
    );
  }

  const display = displayOf(view, stage.harness);

  if (stage.k === "install") {
    return (
      <Card title={`Installing the ${display} CLI…`} actions={actions} step={1} status={installError ? "Install failed" : `Installing ${display} CLI…`}>
        {installError ? (
          <>
            <Alert>{`The ${display} CLI did not install: ${installError}`}</Alert>
            <div className={styles.row}>
              <Button variant="primary" busy={busy} onClick={() => void choose(stage.harness)}>
                Try again
              </Button>
              {back}
            </div>
          </>
        ) : (
          <>
            <div className={styles.waiting} data-testid="installing">
              <span className={styles.ring} aria-hidden="true" />
              <p className={styles.lead}>The node is installing it. Sign-in starts on its own once it is done.</p>
            </div>
            {error && <Alert>{error}</Alert>}
            <div className={styles.row}>{back}</div>
          </>
        )}
      </Card>
    );
  }

  const r = report(stage.runtime);

  if (stage.k === "method") {
    const list = r ? hows(r) : [];
    return (
      <Card title={`Sign in to ${display}`} actions={actions} step={1} status={r ? `${display} CLI ready` : `Adding ${stage.runtime}…`}>
        <p className={styles.lead}>Choose how to sign in.</p>
        {list.length > 0 && (
          <div className={styles.methods} role="group" aria-label="Sign-in method">
            {list.map((h, i) => (
              <Button key={`${h.method}:${h.provider ?? ""}`} variant={i === 0 ? "primary" : "secondary"} size="md" disabled={busy} onClick={() => void start(stage.harness, stage.runtime, h)}>
                {h.label}
              </Button>
            ))}
          </div>
        )}
        {error && <Alert>{error}</Alert>}
        <div className={styles.row}>{back}</div>
      </Card>
    );
  }

  const failed = failedSince(r, stage.prior);
  const again = (
    <Button variant="primary" busy={busy} onClick={() => void start(stage.harness, stage.runtime, stage.how)}>
      {failed ? "Try again" : "Start sign-in again"}
    </Button>
  );
  const otherWays = r && hows(r).length > 1 && (
    <Button variant="link" onClick={() => (setStage({ k: "method", harness: stage.harness, runtime: stage.runtime }), setError(null))}>
      Other ways to sign in
    </Button>
  );

  if (failed) {
    return (
      <Card title={`Sign in to ${display}`} actions={actions} step={1} status="Sign-in did not work">
        <Alert>{`${display} did not accept the sign-in${r?.last_failure?.message ? `: ${r.last_failure.message}` : "."}`}</Alert>
        <div className={styles.row}>
          {again}
          <Button variant="link" onClick={() => (setStage({ k: "pick" }), setError(null))}>
            Pick another runtime
          </Button>
        </div>
      </Card>
    );
  }

  if (stage.k === "checking") {
    return (
      <Card title={`Sign in to ${display}`} actions={actions} step={1} status="Checking the sign-in…">
        <div className={styles.waiting} data-testid="checking">
          <span className={styles.ring} aria-hidden="true" />
          <p className={styles.lead}>Sent to the node, sealed. It checks the sign-in now; Desktop continues once {display} is ready.</p>
        </div>
      </Card>
    );
  }

  return (
    <SignIn
      key={`${stage.runtime}:${stage.login.form?.form ?? stage.login.device?.url ?? ""}`}
      display={display}
      login={stage.login}
      form={stage.form}
      bad={stage.bad}
      actions={actions}
      busy={busy}
      error={error}
      again={again}
      footer={
        <>
          {otherWays}
          {back}
        </>
      }
      onSent={() => {
        refresh();
        setStage({ k: "checking", harness: stage.harness, runtime: stage.runtime, how: stage.how, prior: stage.prior });
      }}
    />
  );
}

/** Where a sign-in link goes, as shown: host and path, no query. */
function shortUrl(url: string) {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

/**
 * Stage 1b, by the login's shape:
 * 1. `device.url` + `form` (Claude, Antigravity): open the sign-in page,
 *    paste its code back here.
 * 2. `device.url` + `device.code`, no form (Codex): copy the code, enter
 *    it on the sign-in page; the node finishes on its own.
 * 3. `form` alone (API keys, setup tokens): masked inputs.
 * A form's values are checked as typed and sealed here.
 */
function SignIn({
  display,
  login,
  form,
  bad,
  actions,
  busy,
  error,
  again,
  footer,
  onSent,
}: {
  display: string;
  login: WebLogin;
  form: LoginForm | null;
  bad: string | null;
  actions?: ReactNode;
  busy: boolean;
  error: string | null;
  again: ReactNode;
  footer: ReactNode;
  onSent: () => void;
}) {
  const api = useAxe();
  const [values, setValues] = useState<Record<string, FormValue>>({});
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const device = login.device;
  const url = device?.url ?? null;
  const pasteBack = !!url && !!login.form;
  const deviceCode = !login.form && device?.code ? device.code : null;

  if (login.form && (bad || !form)) {
    return (
      <Card title={`Sign in to ${display}`} actions={actions} step={1} status="Nothing was sent">
        <Alert>{`This sign-in form could not be verified: ${bad ?? "no form"}. Nothing was sent.`}</Alert>
        {error && <Alert>{error}</Alert>}
        <div className={styles.row}>
          {again}
          {footer}
        </div>
      </Card>
    );
  }

  const fields = form?.spec.fields ?? [];
  const complete = allValid(fields, values);

  const send = async () => {
    if (!form || !login.form || !complete) return;
    setSending(true);
    setSendError(null);
    try {
      if (Date.now() > form.expires) throw new Error(`this sign-in form expired at ${form.spec.expires}`);
      const sealed = await sealForm(form, values);
      const done = await unwrap(api.hubAction({ type: "submitForm", formId: login.form.form, sealed }));
      if (done.error) throw new Error(done.error);
      setValues({});
      onSent();
    } catch (e) {
      setSendError(message(e));
    } finally {
      setSending(false);
    }
  };

  const openButton = url && (
    <Button variant={deviceCode ? "primary" : "secondary"} onClick={() => void api.openExternal(url)}>
      Open Sign-In ↗
    </Button>
  );

  const subtitle = deviceCode
    ? "Copy this one-time code and enter it in your browser. Desktop continues automatically."
    : pasteBack
      ? "Sign in once so your bots can run on this server."
      : `Paste your ${display} key. It is sealed on this Mac before it leaves.`;

  return (
    <Card title={`Sign in to ${display}`} actions={actions} step={1} status={deviceCode || (!login.form && url) ? "Waiting for browser confirmation…" : `${display} CLI ready`}>
      <p className={styles.lead}>{subtitle}</p>
      {deviceCode && (
        <div className={styles.panel}>
          <div className={styles.panelText}>
            <span className={styles.panelTitle}>1. Copy your device code</span>
            <code className={styles.deviceCode} data-testid="device-code">
              {deviceCode}
            </code>
          </div>
          <Button
            onClick={() => {
              void api.copyText(deviceCode).then(
                (r) => r.ok && setCopied(true),
                () => {},
              );
            }}
          >
            {copied ? "Copied" : "Copy code"}
          </Button>
        </div>
      )}
      {url && (
        <div className={styles.panel}>
          <div className={styles.panelText}>
            <span className={styles.panelTitle}>{deviceCode ? "2. Enter it in your browser" : "1. Sign in in your browser"}</span>
            <span className={styles.panelSub}>
              Opens <code className={styles.chip}>{shortUrl(url)}</code> {deviceCode ? "to authorize this runtime." : "to sign in and get your code."}
            </span>
          </div>
          {openButton}
        </div>
      )}
      {device && !url && <pre className={styles.output}>{device.output}</pre>}
      {form && (
        <form
          className={styles.fields}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <SealedFormFields
            fields={fields}
            values={values}
            onChange={(name, v) => setValues((x) => ({ ...x, [name]: v ?? "" }))}
            labelOf={pasteBack ? () => "2. Paste the code here" : undefined}
            placeholderOf={pasteBack ? () => "Paste the code from your browser…" : undefined}
            masked={() => !pasteBack}
            multiline={false}
          />
          <p className={styles.hint} data-testid="sealed-note">
            Sealed locally to the node&apos;s key <code className={styles.chip}>{form.fingerprint}</code> before sending. The server never sees it.
          </p>
          {(sendError || error) && <Alert>{sendError ?? error}</Alert>}
          <div className={styles.row}>
            <Button type="submit" variant="primary" size="md" busy={sending} disabled={!complete || busy}>
              {pasteBack ? "Finish sign-in" : "Seal and send"}
            </Button>
            {sendError && again}
            {footer}
          </div>
        </form>
      )}
      {!form && (
        <>
          {error && <Alert>{error}</Alert>}
          <div className={styles.row}>{footer}</div>
        </>
      )}
    </Card>
  );
}
