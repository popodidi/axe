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
import type { RuntimesView } from "../../lib/runtimes";
import { Alert, AlertDialog, Button, Input, Panel, PanelHead, QrCode, Select, Spinner, useToast } from "../ui";
import { StateBadge } from "./side-pane";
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
      <RuntimeCard key={bot.name} base={base} bot={bot} onOpenRuntimes={onOpenRuntimes} />
      <GlossaryCard key={`glossary ${bot.name}`} base={base} bot={bot} />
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
  const act = async (key: string, run: () => Promise<string | null>) => {
    setPending(key);
    setNote(null);
    try {
      const text = await run();
      if (text) setNote({ text });
    } catch (e) {
      setNote({ text: errorText(e), error: true });
    } finally {
      setPending(null);
      reload();
    }
  };
  const took = (r: Channel) => {
    if (r.pair_url && r.expires_at) setPair({ url: r.pair_url, expires: r.expires_at });
  };
  const patch = (key: string, body: Record<string, unknown>, done: string) =>
    act(key, async () => {
      took(await portalWrite<Channel>(base, "PATCH", path, body));
      return done;
    });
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
                pending={pending === "ops"}
                onChange={(v) => patch("ops", { ops: v }, v ? "Now the ops bot." : "No longer the ops bot.")}
              />
              <Toggle
                label="Activity line"
                hint="The thinking line shows the run's current step"
                checked={c.options.thinking_activity}
                pending={pending === "activity"}
                onChange={(v) =>
                  patch("activity", { options: { thinking_activity: v } }, `Activity line ${v ? "on" : "off"}.`)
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
                  setPair(null);
                  void act("disconnect", async () => {
                    await portalWrite(base, "DELETE", path);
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

function Toggle({
  label,
  hint,
  checked,
  pending = false,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  /** Its change is waiting on the server. */
  pending?: boolean;
  onChange: (v: boolean) => void;
}) {
  // Shows the press at once; the server's value wins when it arrives.
  const [on, setOn] = useState(checked);
  const [seen, setSeen] = useState(checked);
  if (seen !== checked) {
    setSeen(checked);
    setOn(checked);
  }
  return (
    <label className={styles.toggle}>
      <input
        type="checkbox"
        aria-busy={pending || undefined}
        checked={on}
        onChange={(e) => {
          setOn(e.target.checked);
          onChange(e.target.checked);
        }}
      />
      <span>
        {label}
        {pending && (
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
  useEffect(() => {
    const c = new AbortController();
    getJson<RuntimesView>(`${base}/api/runtimes`, { signal: c.signal })
      .then((v) => setRuntimes((v.runtimes ?? []).filter((r) => !r.pending).map((r) => r.name)))
      .catch(() => {});
    return () => c.abort();
  }, [base]);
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

/**
 * The bot's voice glossary over `PATCH /api/bots/<name>` (task 3329): terms
 * and names its voice inputs are corrected with when the node runs the
 * experimental voice correction. Stored on the bot, so it survives runtime
 * swaps, new sessions and renames; empty clears it.
 */
function GlossaryCard({ base, bot }: { base: string; bot: Bot }) {
  const stored = bot.glossary ?? "";
  const [text, setText] = useState(stored);
  const [saved, setSaved] = useState(stored);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const dirty = text !== saved;
  return (
    <Panel aria-label="Voice glossary" className={styles.card}>
      <PanelHead label="Voice glossary" />
      <form
        className={styles.form}
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !dirty) return;
          setBusy(true);
          setNote(null);
          try {
            await portalWrite(base, "PATCH", `/api/bots/${enc(bot.name)}`, {
              glossary: text,
              why: "edited in the portal",
            });
            setSaved(text);
            setNote({ text: text.trim() ? "Saved the glossary." : "Cleared the glossary." });
          } catch (err) {
            setNote({ text: errorText(err), error: true });
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className={styles.field}>
          <span>Terms and names</span>
          <textarea
            className={styles.text}
            rows={4}
            placeholder="DeepSeek, SQLite, Docker"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <p className={styles.note}>
          Voice notes are corrected with these words when the node runs the experimental voice correction. Kept
          across runtime changes and renames.
        </p>
        <div className={styles.actions}>
          <Button type="submit" variant="primary" busy={busy} disabled={!busy && !dirty}>
            Save
          </Button>
          {dirty && (
            <Button variant="ghost" disabled={busy} onClick={() => setText(saved)}>
              Revert
            </Button>
          )}
        </div>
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
