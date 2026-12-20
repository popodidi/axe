"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import { errorText, portalWrite } from "../../lib/portal-write";
import {
  cardState,
  errorFix,
  stateLabel,
  timeLeft,
  tokenLooksValid,
  type Channel,
  type Identity,
} from "../../lib/channels";
import { archiveSummary, type ArchiveChange, type Bot } from "../../lib/bots";
import { botNodeId, onNode, type RuntimesView } from "../../lib/runtimes";
import { enrolled, nodeList, nodeStatus, platform, type NodeView } from "../../lib/nodes";
import {
  Alert,
  AlertDialog,
  Button,
  Input,
  Panel,
  PanelHead,
  QrCode,
  Select,
  Spinner,
  useOptimisticAction,
  useToast,
} from "../ui";
import { StateBadge } from "./side-pane";
import { useFleet } from "./nodes";
import { BotPlacement } from "./placement";
import styles from "./bot-settings.module.css";

const enc = encodeURIComponent;
/** While a pairing link is open the card also polls, in case the stream is down. */
const PAIRING_POLL_MS = 3000;

/**
 * The bot pane's Settings tab (design §3.4.1, §3.4.8; task 2995): its
 * Telegram card, runtime (the one basic the portal edits, task 3046) and archive.
 */
export function BotSettings({
  base,
  bot,
  revision,
  now,
  onOpenRuntimes,
}: {
  base: string;
  bot: Bot;
  revision: number;
  now: number;
  onOpenRuntimes: () => void;
}) {
  return (
    <>
      <TelegramCard base={base} bot={bot.name} revision={revision} now={now} />
      <PlacementCard key={`placement ${bot.name}`} base={base} bot={bot} revision={revision} />
      <RuntimeCard key={bot.name} base={base} bot={bot} onOpenRuntimes={onOpenRuntimes} />
      <ArchiveCard key={`archive ${bot.name}`} base={base} bot={bot} />
    </>
  );
}

type Note = { text: string; error?: boolean } | null;

/** A control's share of a write in flight: busy when it was pressed, else disabled while another runs. */
type Press = { busy?: boolean; disabled?: boolean };

function Status({ note }: { note: Note }) {
  if (!note) return null;
  return note.error ? <Alert>{note.text}</Alert> : <p role="status" className={styles.note}>{note.text}</p>;
}

/** The one-use pairing link the last connect, re-pair or new-bot token returned. */
type Pair = { url: string; expires: string };

function useChannel(base: string, bot: string, revision: number) {
  const [tick, setTick] = useState(0);
  const live = useLive<{ channel: Channel | null; owner: Identity | null }>(
    async (signal) => {
      const [c, o] = await Promise.all([
        getJson<{ channels: Channel[] }>(`${base}/api/bots/${enc(bot)}/channels`, { signal }),
        getJson<{ identities: Identity[] }>(`${base}/api/owner/identities`, { signal }).catch(() => null),
      ]);
      return {
        channel: c.channels.find((x) => x.kind === "telegram") ?? null,
        owner: o?.identities.find((i) => i.kind === "telegram") ?? null,
      };
    },
    `${base} ${bot}`,
    revision + tick,
  );
  return { ...live, reload: () => setTick((n) => n + 1) };
}

/** The Telegram card: not connected, pairing, connected, error, disabled (§3.4.8). */
export function TelegramCard({
  base,
  bot,
  revision,
  now,
}: {
  base: string;
  bot: string;
  revision: number;
  now: number;
}) {
  const { value, error, reload } = useChannel(base, bot, revision);
  const [pair, setPair] = useState<Pair | null>(null);
  const [note, setNote] = useState<Note>(null);
  // The action waiting on the server (its control is busy); every other
  // control waits too.
  const [pending, setPending] = useState<string | null>(null);
  const busy = pending !== null;
  const press = (key: string) => (pending === key ? { busy: true } : { disabled: busy });
  const [replacing, setReplacing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const c = value?.channel;
  const state = value ? cardState(c) : null;
  const pairing = state === "pairing";
  // Polls while pairing: the flip to active also arrives on the change stream.
  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(reload, PAIRING_POLL_MS);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairing]);
  // Paired: the link is used up.
  const prev = useRef(state);
  useEffect(() => {
    if (prev.current === "pairing" && state !== "pairing") setPair(null);
    prev.current = state;
  }, [state]);
  // A link from another state (or another bot) is not shown.
  const shownPair = pairing ? pair : null;
  const path = `/api/bots/${enc(bot)}/channels/telegram`;
  // `rethrow`: the caller (an optimistic toggle) rolls back on the error too.
  const act = async (key: string, run: () => Promise<string | null>, rethrow = false) => {
    setPending(key);
    setNote(null);
    try {
      const text = await run();
      if (text) setNote({ text });
    } catch (e) {
      setNote({ text: errorText(e), error: true });
      if (rethrow) throw e;
    } finally {
      setPending(null);
      reload();
    }
  };
  const took = (r: Channel) => {
    if (r.pair_url && r.expires_at) setPair({ url: r.pair_url, expires: r.expires_at });
  };
  const patch = (key: string, body: Record<string, unknown>, done: string, rethrow = false) =>
    act(
      key,
      async () => {
        took(await portalWrite<Channel>(base, "PATCH", path, body));
        return done;
      },
      rethrow,
    );
  const failed = (text: string) => setNote({ text, error: true });
  const chip = c ? stateLabel(c.state) : null;
  return (
    <Panel aria-label="Telegram" className={styles.card}>
      <PanelHead
        label="Telegram"
        meta={chip ? <StateBadge tone={chip.tone}>{chip.text}</StateBadge> : value ? "Not connected" : undefined}
      />
      {error && !value && <Alert>Could not load the channel: {error}</Alert>}
      {state === "none" && (
        <Connect
          pending={pending}
          onConnect={(token, takeOver) =>
            act(takeOver ? "take-over" : "connect", async () => {
              const r = await portalWrite<Channel>(base, "PUT", path, { token, take_over: takeOver });
              took(r);
              return r.state === "active" ? `Connected @${r.username}.` : null;
            })
          }
          error={note?.error ? note.text : null}
        />
      )}
      {c && (
        <>
          <dl className={styles.facts}>
            <Fact label="Bot">{c.username ? `@${c.username}` : "–"}</Fact>
            <Fact label="Owner">
              {value?.owner
                ? `${value.owner.display || "Telegram user"} (${value.owner.external_user_id})`
                : "Not paired yet"}
            </Fact>
            <Fact label="Chats">{c.chats.length ? c.chats.join(", ") : "None yet"}</Fact>
          </dl>
          {state === "pairing" && (
            <PairStep
              username={c.username}
              pair={shownPair}
              now={now}
              newLink={press("pair")}
              onNewLink={() =>
                act("pair", async () => {
                  took(await portalWrite<Channel>(base, "POST", `${path}/pair`));
                  return null;
                })
              }
            />
          )}
          {state === "error" && (
            <ErrorStep
              message={c.last_error}
              busy={busy}
              retry={press("enable")}
              onEnable={() => patch("enable", { enabled: true }, "Enabled again; its poller restarts.")}
              onReplace={() => setReplacing(true)}
            />
          )}
          {state === "active" && (
            <fieldset className={styles.toggles} disabled={busy}>
              <legend className={styles.legend}>Options</legend>
              <Toggle
                label="Ops bot"
                hint="Sends the owner's alerts and cards"
                checked={c.ops}
                read={c}
                onError={failed}
                onChange={(v) => patch("ops", { ops: v }, v ? "Now the ops bot." : "No longer the ops bot.", true)}
              />
              <Toggle
                label="Activity line"
                hint="The thinking line shows the run's current step"
                checked={c.options.thinking_activity}
                read={c}
                onError={failed}
                onChange={(v) =>
                  patch("activity", { options: { thinking_activity: v } }, `Activity line ${v ? "on" : "off"}.`, true)
                }
              />
            </fieldset>
          )}
          {replacing ? (
            <ReplaceToken
              pending={pending}
              takeOver={state === "error" && errorFix(c.last_error) === "webhook"}
              onCancel={() => setReplacing(false)}
              onReplace={(token, extra) =>
                act(extra.new_bot ? "replace-new" : "replace", async () => {
                  const r = await portalWrite<Channel>(base, "PATCH", path, { token, ...extra });
                  took(r);
                  setReplacing(false);
                  return r.pair_url ? "Token replaced for a new Telegram bot: pair it again." : "Token replaced.";
                })
              }
              error={note?.error ? note.text : null}
            />
          ) : confirm ? (
            <div className={styles.actions} role="group" aria-label="Disconnect Telegram?">
              <span className={styles.note}>
                Stops the poller and deletes the token and chats; message history stays.
              </span>
              <Button onClick={() => setConfirm(false)}>Keep</Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  setConfirm(false);
                  void act("disconnect", async () => {
                    await portalWrite(base, "DELETE", path);
                    // A failed disconnect keeps the pairing link it had.
                    setPair(null);
                    return "Disconnected.";
                  });
                }}
              >
                Disconnect @{c.username ?? bot}
              </Button>
            </div>
          ) : (
            <div className={styles.actions}>
              {state === "active" && (
                <Button
                  {...press("repair")}
                  onClick={() =>
                    act("repair", async () => {
                      took(await portalWrite<Channel>(base, "POST", `${path}/pair`));
                      return "New pairing link below; the current chats keep working.";
                    })
                  }
                >
                  Re-pair
                </Button>
              )}
              {state === "disabled" ? (
                <Button {...press("enable")} onClick={() => patch("enable", { enabled: true }, "Enabled.")}>
                  Enable
                </Button>
              ) : (
                state !== "error" && (
                  <Button
                    {...press("disable")}
                    onClick={() => patch("disable", { enabled: false }, "Disabled; its poller stopped.")}
                  >
                    Disable
                  </Button>
                )
              )}
              {state !== "error" && (
                <Button disabled={busy} onClick={() => setReplacing(true)}>
                  Replace token
                </Button>
              )}
              <Button variant="ghost" {...press("disconnect")} onClick={() => setConfirm(true)}>
                Disconnect…
              </Button>
            </div>
          )}
          {state === "active" && pair && (
            <PairStep username={c.username} pair={pair} now={now} />
          )}
        </>
      )}
      {!replacing && state !== "none" && <Status note={note} />}
    </Panel>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.fact}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * An option the server owns, written optimistically (`useOptimisticAction`):
 * the press shows at once, a spinner only if the write is still out after
 * 250 ms, a failure or a timeout rolls back to the server's value (the card
 * shows the error), and the server's value wins when it moves.
 */
function Toggle({
  label,
  hint,
  checked,
  read,
  onChange,
  onError,
}: {
  label: string;
  hint: string;
  /** The server's value. */
  checked: boolean;
  /** The record it was read from (a new one on every load). */
  read: unknown;
  /** The write; rejects when it failed. */
  onChange: (v: boolean) => Promise<unknown>;
  onError: (message: string) => void;
}) {
  const opt = useOptimisticAction<boolean>({ value: checked, read, action: onChange, onError, errorText });
  return (
    <label className={styles.toggle}>
      <input
        type="checkbox"
        aria-busy={opt.pending || undefined}
        checked={opt.value}
        onChange={(e) => opt.run(e.target.checked)}
      />
      <span>
        {label}
        {opt.pending && (
          <>
            {" "}
            <Spinner />
          </>
        )}
        <span className={styles.hint}>{hint}</span>
      </span>
    </label>
  );
}

/** Not connected: BotFather's three steps, then the token. */
function Connect({
  pending,
  error,
  onConnect,
}: {
  /** The write in flight: `connect` or `take-over` is this form's. */
  pending: string | null;
  error: string | null;
  onConnect: (token: string, takeOver: boolean) => void;
}) {
  const [token, setToken] = useState("");
  const webhook = !!error && /webhook/i.test(error);
  const ok = tokenLooksValid(token);
  return (
    <form
      className={styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !pending) onConnect(token.trim(), false);
      }}
    >
      <ol className={styles.steps}>
        <li>
          In Telegram, open{" "}
          <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">
            @BotFather
          </a>{" "}
          and send <code>/newbot</code>.
        </li>
        <li>Pick a name and a username ending in <code>bot</code>.</li>
        <li>Paste the token BotFather gives you here. It is stored sealed on the server and never shown again.</li>
      </ol>
      <label className={styles.field}>
        <span>Bot token</span>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="123456789:AA…"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      {token && !ok && <p className={styles.note}>A token looks like 123456789:AA… (digits, a colon, then letters).</p>}
      <div className={styles.actions}>
        <Button
          type="submit"
          variant="primary"
          busy={pending === "connect"}
          disabled={pending !== "connect" && (!!pending || !ok)}
        >
          Connect
        </Button>
        {webhook && (
          <Button
            busy={pending === "take-over"}
            disabled={pending !== "take-over" && (!!pending || !ok)}
            onClick={() => onConnect(token.trim(), true)}
          >
            Take over the webhook and connect
          </Button>
        )}
      </div>
      {error && <Alert>{error}</Alert>}
    </form>
  );
}

/** Pairing: the one-use link and its QR; the card flips to active once the owner taps Start. */
function PairStep({
  username,
  pair,
  now,
  newLink = {},
  onNewLink,
}: {
  username: string | null;
  pair: Pair | null;
  now: number;
  /** The New link / Make a pairing link button's share of a write in flight. */
  newLink?: Press;
  onNewLink?: () => void;
}) {
  const left = pair ? timeLeft(pair.expires, now) : null;
  const expired = left === "expired";
  return (
    <div className={styles.pair} aria-label="Pairing">
      {pair && !expired ? (
        <>
          <QrCode value={pair.url} label={`QR code for ${pair.url}`} />
          <div className={styles.pairText}>
            <p>
              Open this link on the phone with your Telegram and tap <strong>Start</strong>
              {username ? (
                <>
                  {" "}
                  in the chat with <strong>@{username}</strong>
                </>
              ) : null}
              , or scan the code:
            </p>
            <p>
              <a href={pair.url} target="_blank" rel="noopener noreferrer" className={styles.link}>
                {pair.url}
              </a>
            </p>
            <p className={styles.note}>
              One use, valid for {left}. The first account to pair becomes this axe&apos;s owner; this page
              updates when it does.
            </p>
            {onNewLink && (
              <div>
                <Button {...newLink} onClick={onNewLink}>
                  New link
                </Button>
              </div>
            )}
          </div>
        </>
      ) : (
        <div className={styles.pairText}>
          <p>
            {expired
              ? "The pairing link expired."
              : "Waiting for the owner to pair: make a pairing link and open it on your phone."}
          </p>
          {onNewLink && (
            <div>
              <Button variant="primary" {...newLink} onClick={onNewLink}>
                Make a pairing link
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** `error`: the message and its one fix (§3.4.8). */
function ErrorStep({
  message,
  busy,
  retry,
  onEnable,
  onReplace,
}: {
  message: string | null;
  busy: boolean;
  /** Retry's share of a write in flight. */
  retry: Press;
  onEnable: () => void;
  onReplace: () => void;
}) {
  const fix = errorFix(message);
  return (
    <div className={styles.form}>
      <Alert>{message || "The channel stopped with an error."}</Alert>
      <div className={styles.actions}>
        {fix === "token" ? (
          <Button variant="primary" disabled={busy} onClick={onReplace}>
            Replace token
          </Button>
        ) : fix === "webhook" ? (
          <Button variant="primary" disabled={busy} onClick={onReplace}>
            Take over the webhook
          </Button>
        ) : (
          <Button variant="primary" {...retry} onClick={onEnable}>
            Retry
          </Button>
        )}
      </div>
    </div>
  );
}

/** Replace token: the same Telegram bot keeps its chats; another bot pairs again. */
function ReplaceToken({
  pending,
  takeOver,
  error,
  onCancel,
  onReplace,
}: {
  /** The write in flight: `replace` or `replace-new` is this form's. */
  pending: string | null;
  takeOver: boolean;
  error: string | null;
  onCancel: () => void;
  onReplace: (token: string, extra: { new_bot?: boolean; take_over?: boolean }) => void;
}) {
  const [token, setToken] = useState("");
  const ok = tokenLooksValid(token);
  const otherBot = !!error && /different Telegram bot/i.test(error);
  const webhook = takeOver || (!!error && /webhook/i.test(error));
  return (
    <form
      className={styles.form}
      aria-label="Replace token"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && !pending) onReplace(token.trim(), webhook ? { take_over: true } : {});
      }}
    >
      <label className={styles.field}>
        <span>New bot token</span>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="123456789:AA…"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      <div className={styles.actions}>
        <Button
          type="submit"
          variant="primary"
          busy={pending === "replace"}
          disabled={pending !== "replace" && (!!pending || !ok)}
        >
          {webhook ? "Take over and replace" : "Replace token"}
        </Button>
        {otherBot && (
          <Button
            busy={pending === "replace-new"}
            disabled={pending !== "replace-new" && (!!pending || !ok)}
            onClick={() => onReplace(token.trim(), { new_bot: true })}
          >
            Switch to this Telegram bot
          </Button>
        )}
        <Button variant="ghost" disabled={!!pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && <Alert>{error}</Alert>}
    </form>
  );
}

/**
 * The bot's runtime over `PATCH /api/bots/<name>` (task 3046, owner msg #8490):
 * the only basic the portal edits; labels, identity and conduct are shown
 * elsewhere on the bot page and change through the CLI or API.
 */
function RuntimeCard({ base, bot, onOpenRuntimes }: { base: string; bot: Bot; onOpenRuntimes: () => void }) {
  const [agent, setAgent] = useState(bot.agent);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [runtimes, setRuntimes] = useState<string[]>([]);
  // A bot uses only its own node's runtimes (task 3574).
  const node = botNodeId(bot.node);
  useEffect(() => {
    const c = new AbortController();
    getJson<RuntimesView>(`${base}${onNode("/api/runtimes", node)}`, { signal: c.signal })
      .then((v) => setRuntimes((v.runtimes ?? []).filter((r) => !r.pending).map((r) => r.name)))
      .catch(() => {});
    return () => c.abort();
  }, [base, node]);
  const dirty = agent !== bot.agent;
  const agents = Array.from(new Set([bot.agent, ...runtimes]));
  return (
    <Panel aria-label="Runtime" className={styles.card}>
      <PanelHead label="Runtime" />
      <form
        className={styles.form}
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !dirty) return;
          setBusy(true);
          setNote(null);
          try {
            await portalWrite(base, "PATCH", `/api/bots/${enc(bot.name)}`, { agent, why: "edited in the portal" });
            setNote({ text: `Saved runtime ${agent}.` });
          } catch (err) {
            setNote({ text: errorText(err), error: true });
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className={styles.field}>
          <span>Runtime</span>
          <Select
            ariaLabel="Runtime"
            value={agent}
            options={agents.map((a) => ({ value: a, label: a }))}
            onChange={setAgent}
          />
        </div>
        <p className={styles.note}>
          {(bot.allowed_nodes?.length ?? 0) > 1
            ? `The list shows node ${node}'s runtimes, the first allowed node. `
            : node
              ? `It lives on node ${node} and uses only that node's runtimes. `
              : ""}
          Changing the runtime starts a fresh session; notes and history stay. Manage logins in{" "}
          <Button variant="link" onClick={onOpenRuntimes}>
            Runtimes
          </Button>
          .
        </p>
        <div className={styles.actions}>
          <Button type="submit" variant="primary" busy={busy} disabled={!busy && !dirty}>
            Save
          </Button>
          {dirty && (
            <Button variant="ghost" disabled={busy} onClick={() => setAgent(bot.agent)}>
              Revert
            </Button>
          )}
        </div>
        <Status note={note} />
      </form>
    </Panel>
  );
}

/** A node as the Pinned node select names it: `cloud (active · linux/amd64)`. */
function nodeOption(n: NodeView) {
  const s = nodeStatus(n);
  const p = platform(n);
  return { value: n.name, label: `${n.name} (${s.word.toLowerCase()}${p ? ` · ${p}` : ""})` };
}

/** Whether the bot's runtime `agent` is ready on a node, from its runtimes (`GET /api/runtimes?node=`). */
function runtimeOn(agent: string, v: RuntimesView | null | undefined) {
  const list = (v?.runtimes ?? []).filter((r) => !r.pending);
  const r = list.find((x) => x.name === agent) ?? list.find((x) => x.harness === agent || x.harness.startsWith(`${agent}-`));
  return r ? { name: r.name, ok: r.state === "ok", state: r.state.replace(/_/g, " ") } : null;
}

/**
 * Placement. A bot the owner allows on several nodes (`allowed_nodes`, store
 * doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §6.2, task
 * 4143) is shown read-only: its allowed nodes in order, the nodes its next
 * wake tries and the one it runs on now (no controls).
 * A bot on one node keeps the move below (single-node parity).
 */
function PlacementCard({ base, bot, revision }: { base: string; bot: Bot; revision: number }) {
  const allowed = bot.allowed_nodes?.length ? bot.allowed_nodes : [];
  return allowed.length > 1 ? (
    <AllowedNodesCard base={base} bot={bot} allowed={allowed} revision={revision} />
  ) : (
    <MoveCard base={base} bot={bot} />
  );
}

/** A multi-node bot's placement, display only (`BotPlacement`). */
function AllowedNodesCard({ base, bot, allowed, revision }: { base: string; bot: Bot; allowed: string[]; revision: number }) {
  const { nodes } = useFleet(base, true, revision);
  return (
    <Panel aria-label="Placement" className={styles.card}>
      <PanelHead label="Placement" meta={`${allowed.length} allowed nodes`} />
      <BotPlacement base={base} bot={bot.name} allowed={allowed} revision={revision} nodes={nodes} />
      <p className={styles.note}>
        Each wake goes to the first node in this order that is live with a ready runtime. Its session starts fresh
        when a wake lands on another node than the last one; notes and history stay.
      </p>
    </Panel>
  );
}

/**
 * Move a one-node bot (multi-node phase 3, task 3644; decision F): to another
 * node with `PATCH /api/bots/<name>` `{node, stop, why}`. Before the move it
 * shows what follows: the runtime check on the target (the server refuses a
 * target without the runtime), the session reset and fresh workspace, and its
 * services and tunnels moving.
 */
function MoveCard({ base, bot }: { base: string; bot: Bot }) {
  const current = botNodeId(bot.node);
  const [nodes, setNodes] = useState<NodeView[] | null>(null);
  const [target, setTarget] = useState(current ?? "");
  const [why, setWhy] = useState("");
  const [stop, setStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [check, setCheck] = useState<{ node: string; view: RuntimesView | null } | null>(null);
  const toast = useToast();
  useEffect(() => {
    const c = new AbortController();
    getJson<unknown>(`${base}/api/nodes`, { signal: c.signal })
      .then((v) => setNodes(enrolled(nodeList(v))))
      .catch(() => setNodes([]));
    return () => c.abort();
  }, [base, bot.node]);
  const moving = !!target && target !== current;
  useEffect(() => {
    if (!moving) return;
    const c = new AbortController();
    getJson<RuntimesView>(`${base}${onNode("/api/runtimes", target)}`, { signal: c.signal })
      .then((view) => setCheck({ node: target, view }))
      .catch(() => {
        if (!c.signal.aborted) setCheck({ node: target, view: null });
      });
    return () => c.abort();
  }, [base, target, moving]);
  // One node: nothing to move between; the card says where it lives.
  if (!nodes || (nodes.length < 2 && !moving)) {
    return current ? (
      <Panel aria-label="Placement" className={styles.card}>
        <PanelHead label="Placement" meta={current} />
        <p className={styles.note}>It runs on node {current}, the only node. Add another in Nodes to move it.</p>
      </Panel>
    ) : null;
  }
  const to = nodes.find((n) => n.name === target);
  const from = current ?? "no node";
  const rt = check?.node === target ? runtimeOn(bot.agent, check.view) : undefined;
  const offline = !!to && !to.connected;
  const draining = to?.state === "draining";
  const options = [
    ...(current && !nodes.some((n) => n.name === current) ? [{ value: current, label: `${current} (removed)` }] : []),
    ...nodes.map(nodeOption),
  ];
  const reset = () => {
    setTarget(current ?? "");
    setWhy("");
    setStop(false);
    setNote(null);
  };
  return (
    <Panel aria-label="Placement" className={styles.card}>
      <PanelHead label="Placement" meta={current ?? "unplaced"} />
      <form
        className={styles.form}
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !moving) return;
          setBusy(true);
          setNote(null);
          try {
            await portalWrite(base, "PATCH", `/api/bots/${enc(bot.name)}`, {
              node: target,
              stop,
              why: why.trim() || "moved in the portal",
            });
            toast.success(`Moved ${bot.name} to ${target}.`);
            setWhy("");
            setStop(false);
          } catch (err) {
            setNote({ text: errorText(err), error: true });
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className={styles.field}>
          <span>Pinned node</span>
          <Select ariaLabel="Pinned node" value={target} options={options} onChange={(v) => {
            setTarget(v);
            setNote(null);
          }} />
        </div>
        {moving ? (
          <div className={styles.move} role="group" aria-label="Move preview">
            <p className={styles.moveHead}>
              Moving <strong>{bot.name}</strong>: {from} → {target}
            </p>
            <ul className={styles.moveList}>
              <li data-check={rt === undefined ? "pending" : rt?.ok ? "ok" : "bad"}>
                Runtime check:{" "}
                {rt === undefined
                  ? `checking ${bot.agent} on ${target}…`
                  : rt
                    ? rt.ok
                      ? `${rt.name} ready on ${target}`
                      : `${rt.name} is ${rt.state} on ${target}`
                    : check?.view
                      ? `no ${bot.agent} runtime on ${target}; add one there first (the move is refused without it)`
                      : `${target} has not reported its runtimes; checked when it does`}
              </li>
              {(offline || draining) && (
                <li data-check="warn">
                  {target} is {offline ? "offline" : "draining"}: the bot waits there until it {offline ? "connects" : "is undrained"}.
                </li>
              )}
              <li>Its session resets; a fresh workspace is built on {target}. Notes and history stay.</li>
              <li>
                Its services and tunnels on {from} stop{" "}
                and start again on {target}.
              </li>
            </ul>
            <label className={styles.field}>
              <span>Reason (logged with the move and told to the bot)</span>
              <Input value={why} autoComplete="off" placeholder="closer to the data" onChange={(e) => setWhy(e.target.value)} />
            </label>
            <label className={styles.toggle}>
              <input type="checkbox" checked={stop} onChange={(e) => setStop(e.target.checked)} />
              <span>
                Stop its live run if it is busy (<code>--stop</code>)
                <span className={styles.hint}>
                  {bot.live_run ? `Run #${bot.live_run} is live now; without this the move is refused.` : "It has no live run now."}
                </span>
              </span>
            </label>
            <div className={styles.actions}>
              <Button type="submit" variant="primary" busy={busy}>
                Move bot
              </Button>
              <Button variant="ghost" disabled={busy} onClick={reset}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <p className={styles.note}>
            One bot runs on one node: its sessions, workspaces, secrets and services live there. Pick another node to move it.
          </p>
        )}
        <Status note={note} />
      </form>
    </Panel>
  );
}

/**
 * Archive or unarchive the bot (task 3032, owner msg #8432): a reversible
 * retire that keeps all its data. Archiving asks first in an AlertDialog
 * (a refusal stays in the dialog); unarchiving does not. The outcome is a
 * toast.
 */
function ArchiveCard({ base, bot }: { base: string; bot: Bot }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  // The write's outcome shows at once, until the next read of the bot
  // moves off the value it had before the write.
  const [done, setDone] = useState<{ from: boolean; to: boolean } | null>(null);
  const archived = done && done.from === !!bot.archived ? done.to : !!bot.archived;
  const write = async (action: "archive" | "unarchive") => {
    const c = await portalWrite<ArchiveChange>(base, "POST", `/api/bots/${enc(bot.name)}/${action}`);
    toast.success(archiveSummary(action, c));
    setDone({ from: !!bot.archived, to: action === "archive" });
  };
  const unarchive = async () => {
    setBusy(true);
    try {
      await write("unarchive");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel aria-label="Archive" className={styles.card}>
      <PanelHead label="Archive" />
      {archived ? (
        <div className={styles.actions}>
          <span className={styles.note}>
            Archived{bot.archived && bot.archived_at ? ` since ${bot.archived_at.slice(0, 10)}` : ""}: no runs, schedules, services or
            Telegram, and hidden from lists. Unarchiving turns back on only what archiving turned off.
          </span>
          <Button busy={busy} onClick={() => void unarchive()}>
            Unarchive
          </Button>
        </div>
      ) : (
        <div className={styles.actions}>
          <span className={styles.note}>Retire a bot you no longer use. Its data stays and it can be unarchived.</span>
          <Button variant="ghost" onClick={() => setConfirm(true)}>
            Archive…
          </Button>
        </div>
      )}
      <AlertDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Archive ${bot.name}?`}
        description={
          <>
            Stops its live run, cancels queued wakes, pauses it and its schedules and its Telegram channel, and hides it
            from lists. Nothing is deleted; Unarchive turns it back on. Refused while it owns open work (tasks, goals,
            routines, services, tunnels): give that to another bot first with{" "}
            <code>axe bot archive {bot.name} --transfer-to bot:&lt;other&gt;</code>.
          </>
        }
        cancelLabel="Keep"
        confirmLabel={`Archive ${bot.name}`}
        errorText={errorText}
        onConfirm={() => write("archive")}
      />
    </Panel>
  );
}
