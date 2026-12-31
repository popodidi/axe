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
 * sign-in (`runtime-login.tsx`, the same as in Settings), so the page to open
 * is known by the time the button is pressed.
 * Then the bot, in the form New bot has in Settings, with a name to begin with.
 * A runtime that is signed in already goes straight there.
 *
 * Everything is read from live server state, on one node that every call
 * names (`setupNode`): a server with several refuses a call that names none.
 */
import { createProblem, pickOf, type NewBotDraft } from "@axe-os/client-core/bot-manage";
import { MARK } from "@axe-os/tokens";
import { Button, Input } from "@axe-os/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { runtimeReady, type NewBot, type RuntimesView } from "../../shared/api-types";
import type { ConnState } from "../../shared/ipc";
import { plainHttpRisk, type ProfilesState } from "../../shared/profiles";
import { unwrap, useAxe } from "../api";
import { startProblem, type Problem } from "../first-run-words";
import { rowsOf, type RuntimeNode } from "../runtimes-data";
import { useHubBots, useHubFallback, useHubNodes, useHubRuntimes } from "../hub-client";
import { useHudStore } from "../hud-store";
import { INITIAL, useConnection } from "../use-connection";
import { NewBotForm } from "./new-bot";
import { SetupNotice } from "./privacy-notice";
import { CLOUD_CONSOLE, PLAIN_HTTP_WARNING, probeMessage } from "./profile-setup";
import { RuntimeLogin, Trouble, useRuntimeLogin, Waiting, type LoginHow } from "./runtime-login";
import cards from "./activation-banner.module.css";
import styles from "./first-run.module.css";

/** The name the first bot's form begins with. */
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

/** With nothing from this Mac's Axe for this long, say so. */
const LATE_MS = 45_000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The node the first run happens on. With several online it is one other
 * than this Mac's (`mine`), such as an Axe Cloud instance's hosted node: its
 * bots answer while the Mac sleeps, and it has the programs.
 */
export function setupNode(online: readonly { name: string }[], mine: string | undefined): string | undefined {
  return (online.find((n) => n.name !== mine) ?? online[0])?.name;
}

// ---- the parts of a screen ---------------------------------------------------

/** The app icon's mark (web/app/icon.svg), drawn in the text colour. */
const Mark = () => (
  <svg className={styles.mark} viewBox="60 60 392 392" aria-hidden="true">
    <path fill="currentcolor" d={MARK.d} />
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
  const [picked, setPicked] = useState<{ account: Account; how: LoginHow; node?: string } | null>(null);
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
  how: LoginHow;
  view: RuntimesView | undefined;
  node: string | undefined;
  /** Where the sign-in is kept, as the key note names it. */
  where: string;
  embedded: boolean;
  /** What stands in the way of the node, as far as it is known. */
  trouble: string | undefined;
  onHow: (how: LoginHow) => void;
  onRetry: () => void;
  /** Starts Axe here again, then the account's setup. */
  onRestart: () => void;
  onBack: () => void;
  onLog?: () => void;
  onCreate: (bot: NewBot) => Promise<void>;
}) {
  const { harness, name } = account;
  /** Signed in: the bot as it is typed. */
  const [draft, setDraft] = useState<NewBotDraft | null>(null);
  /** The account's other way in: Google has no key, and another provider has nothing else. */
  const other = !account.site || harness === "antigravity" ? null : how.method === "device" ? "key" : "browser";
  const reports = view?.runtimes.filter((r) => r.harness === harness) ?? [];
  const l = useRuntimeLogin({
    harness,
    account: name,
    runtime: reports.find((r) => !runtimeReady(r))?.name,
    signedIn: reports.find(runtimeReady)?.name,
    adds: true,
    view,
    node,
    how,
    asksProvider: !account.site,
    other,
    onReady: (agent) => setDraft({ name: FIRST_BOT, purpose: "", node: node ?? null, agent }),
  });
  const [late, setLate] = useState(false);
  const waits = l.phase === "wait" && !view;
  useEffect(() => {
    if (!waits) return;
    const t = setTimeout(() => setLate(true), LATE_MS);
    return () => {
      clearTimeout(t);
      setLate(false);
    };
  }, [waits]);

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

  const started: Problem | null = late && waits ? { title: "Axe is taking long to start", text: "Try again, or look at the log.", ...(trouble ? { detail: trouble } : {}) } : null;
  if (draft) return <FirstBot embedded={embedded} draft={draft} onChange={setDraft} view={view} node={node} where={where} onCreate={onCreate} />;
  if (started)
    return (
      <Screen {...screen} step="failed" title={`Setting up ${name}`}>
        <Trouble problem={started} onRetry={onRestart} onLog={onLog} />
        <div className={styles.row}>{otherAccount}</div>
      </Screen>
    );
  const setup = l.phase === "wait" || l.phase === "installing";
  const login = <RuntimeLogin l={l} where={where} onRetry={onRetry} onLog={onLog} />;
  if (l.problem)
    return (
      <Screen {...screen} step="failed" title={setup ? `Setting up ${name}` : `Sign in to ${name}`}>
        {login}
        <div className={styles.row}>
          {l.phase !== "installing" && otherWay}
          {otherAccount}
        </div>
      </Screen>
    );
  if (setup)
    return (
      <Screen {...screen} step={l.phase} title={`Setting up ${name}`} lead={`Axe adds what it needs to work with ${name}. This happens once, then you sign in.`}>
        {l.phase === "wait" ? <Waiting testId="starting">Starting Axe on {where}</Waiting> : login}
      </Screen>
    );
  const key = how.method !== "device";
  return (
    <Screen
      {...screen}
      step={key ? "key" : l.phase === "checking" ? "checking" : "signin"}
      title={!key ? `Sign in to ${name}` : account.site ? `Use a ${name} API key` : "Use an API key"}
      lead={!key ? undefined : account.site ? `Usage is billed to your ${name} API account.` : "Pick the provider, then paste a key from your account there."}
    >
      <div className={styles.group}>
        {login}
        <Privacy />
      </div>
      {l.phase !== "checking" && <div className={styles.row}>{otherWay}</div>}
    </Screen>
  );
}

/** The bot, in the same form as Settings → Bots → New bot; what it runs on was just chosen. */
function FirstBot({ embedded, draft, onChange, view, node, where, onCreate }: { embedded: boolean; draft: NewBotDraft; onChange: (d: NewBotDraft) => void; view: RuntimesView | undefined; node: string | undefined; where: string; onCreate: (bot: NewBot) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const name = useRef<HTMLInputElement>(null);
  // The name is a suggestion: typing replaces it, Enter takes it.
  useEffect(() => name.current?.select(), []);
  const nodes: RuntimeNode[] = [{ name: node ?? "", title: where, online: !!view, view, error: null }];
  const rows = rowsOf(nodes);
  const { bot } = pickOf(draft, nodes, rows);
  const create = async () => {
    if (!bot || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await onCreate(bot);
    } catch (e) {
      const text = createProblem(message(e), bot.name);
      if (/is taken/.test(text)) setRefused({ name: bot.name, text });
      else setFailed(text);
      setBusy(false);
    }
  };
  return (
    <Screen embedded={embedded} step="bot" title="Make your first bot" lead="Its chat opens as soon as it is made.">
      <NewBotForm id="first-bot" draft={draft} onChange={onChange} nodes={nodes} rows={rows} problem={refused?.name === draft.name.trim() ? refused.text : null} busy={busy} nameRef={name} placed onSubmit={() => void create()}>
        {failed && (
          <p className={styles.problem} role="alert">
            {failed}
          </p>
        )}
      </NewBotForm>
      <div className={styles.row}>
        <Button data-control="first-run-create" type="submit" form="first-bot" variant="primary" size="md" disabled={!bot} busy={busy}>
          Create bot
        </Button>
      </div>
    </Screen>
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
      const { name } = await unwrap(api.hubAction({ type: "createBot", bot }));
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
