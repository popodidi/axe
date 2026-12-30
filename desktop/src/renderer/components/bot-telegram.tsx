/**
 * A bot's Telegram, in Settings → Bots: connecting with BotFather's token,
 * the link that pairs the owner, options, replacing the token, disconnecting.
 *
 * The token lives in its field until it is sent to its own route, and
 * nowhere else: the server never tells it back, and the part of the window
 * with it or with a pairing link is masked in pictures bots take.
 */
import { DISCONNECT_NOTE } from "@axe-os/client-core/bots";
import { cardState, errorFix, timeLeft, tokenLooksValid } from "@axe-os/client-core/channels";
import type { BotChannel } from "@axe-os/api-types";
import type { HubAction } from "@axe-os/data-hub";
import { Alert, AlertDialog, Button, Input, Panel, PanelHead, QrCode, useToast } from "@axe-os/ui";
import { useEffect, useState } from "react";
import { useAxe } from "../api";
import { aboutBot, Refusal, type BotWrites } from "../bot-writes";
import { Row, SwitchRow } from "./settings-parts";
import styles from "./settings-dialog.module.css";
import own from "./bots-settings.module.css";

type Pair = { url: string; expires: string };
type Asking = { k: "disconnect" | "disable"; open: boolean } | null;

export function BotTelegram({ bot, channel: c, writes, onHeld }: { bot: string; channel: BotChannel | null; writes: BotWrites; /** A token is typed: closing would lose it. */ onHeld: (held: boolean) => void }) {
  const toast = useToast();
  const [pair, setPair] = useState<Pair | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [asking, setAsking] = useState<Asking>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const state = cardState(c);
  const [was, setWas] = useState(state);
  if (was !== state) {
    // Paired, or gone: the link is used up.
    if (was === "pairing") setPair(null);
    if (state === "none") setReplacing(false);
    setWas(state);
  }
  const off = !writes.can("telegram") || pending !== null;
  /** Runs one change; the refusal is told beside the controls. */
  const act = async (key: string, action: HubAction, said: string | null): Promise<true | Refusal> => {
    setPending(key);
    setProblem(null);
    try {
      const r = await writes.send<Partial<BotChannel> | undefined>(action);
      if (r?.pair_url && r.expires_at) setPair({ url: r.pair_url, expires: r.expires_at });
      if (said) toast.success(said, undefined, aboutBot(bot));
      return true;
    } catch (e) {
      const r = e instanceof Refusal ? e : new Refusal(String(e), 0, "");
      setProblem(r.message);
      return r;
    } finally {
      setPending(null);
    }
  };
  if (writes.gone.has("telegram")) return <p className={styles.hint}>This server is too old to change it here.</p>;
  if (!c)
    return (
      <Panel aria-label="Connect Telegram">
        <PanelHead label="Connect Telegram" />
        <ol className={own.steps}>
          <li>In Telegram, open @BotFather and send /newbot.</li>
          <li>Pick a name, and a username that ends in “bot”.</li>
          <li>Paste the token BotFather gives you here.</li>
        </ol>
        <TokenForm key="connect" label="Bot token" submit="Connect" off={!writes.can("telegram")} busy={pending !== null} problem={problem} onHeld={onHeld} onSend={(token, extra) => act("connect", { type: "connectTelegram", bot, token, takeOver: extra.take_over ?? false }, null)} />
      </Panel>
    );
  const name = c.username ? `@${c.username}` : "its Telegram bot";
  const fix = state === "error" ? errorFix(c.last_error) : null;
  const newLink = () => void act("pair", { type: "pairTelegram", bot }, null);
  const enable = () => void act("enable", { type: "editTelegram", bot, edit: { enabled: true } }, "Turned on");
  return (
    <>
      {state === "error" && (
        <>
          <Alert>{c.last_error || "It stopped with an error."}</Alert>
          {fix === "enable" && !replacing && (
            <div className={own.buttons}>
              <Button data-command="bot.manage" data-control="telegram-retry" variant="primary" disabled={off} busy={pending === "enable"} onClick={enable}>
                Try again
              </Button>
            </div>
          )}
        </>
      )}
      {problem && !replacing && <Alert>{problem}</Alert>}
      {(state === "pairing" || pair) && <Pairing name={name} known={c.owner_paired} pair={pair} off={off} busy={pending === "pair"} onNew={newLink} onDone={state === "active" ? () => setPair(null) : undefined} />}
      <Panel aria-label="Telegram bot">
        <Row label="Telegram bot">
          <span>{name}</span>
        </Row>
        <Row label="State">
          <span>{{ none: "", pairing: "Waits to be paired", active: "Connected", error: "Not working", disabled: "Turned off" }[state]}</span>
          {state === "disabled" && (
            <Button data-command="bot.manage" data-control="telegram-enable" disabled={off} busy={pending === "enable"} onClick={enable}>
              Turn on
            </Button>
          )}
          {(state === "active" || state === "pairing") && (
            <Button data-command="bot.manage" data-control="telegram-disable" disabled={off} onClick={() => setAsking({ k: "disable", open: true })}>
              Turn off…
            </Button>
          )}
        </Row>
        {state === "active" && !pair && (
          <Row label="Pair again" hint="A link for the same Telegram account, when its chat is gone. For another account, reset the owner under Connection first.">
            <Button data-command="bot.manage" data-control="telegram-pair" disabled={off} busy={pending === "pair"} onClick={newLink}>
              New link
            </Button>
          </Row>
        )}
      </Panel>
      {state === "active" && (
        <Panel aria-label="Options">
          <SwitchRow data-command="bot.manage" label="Activity line" hint="Shows the current step while it works." checked={c.options.thinking_activity} disabled={off} onChange={(on) => void act("activity", { type: "editTelegram", bot, edit: { options: { thinking_activity: on } } }, on ? "Shows its current step" : "Shows no steps")} />
          <SwitchRow data-command="bot.manage" label="Alerts" hint="The server's alerts and cards come from this bot. One bot sends them at a time." checked={c.ops} disabled={off} onChange={(on) => void act("ops", { type: "editTelegram", bot, edit: { ops: on } }, on ? "Alerts come from this bot" : "Alerts do not come from this bot")} />
        </Panel>
      )}
      <Panel aria-label="Token">
        {replacing ? (
          <>
            <PanelHead label="Replace the token" />
            <TokenForm
              key="replace"
              label="New bot token"
              submit="Replace token"
              takeOver={fix === "webhook"}
              off={!writes.can("telegram")}
              busy={pending !== null}
              problem={problem}
              onHeld={onHeld}
              onCancel={() => {
                setReplacing(false);
                setProblem(null);
              }}
              onSend={async (token, extra) => {
                const r = await act("replace", { type: "editTelegram", bot, edit: { token, ...extra } }, extra.new_bot ? "Another Telegram bot now: pair it again" : "Token replaced");
                if (r === true) setReplacing(false);
                return r;
              }}
            />
          </>
        ) : (
          <Row label="Token" hint="Kept sealed on the server and never shown again.">
            <Button data-command="bot.manage" data-control="telegram-replace" disabled={off} onClick={() => setReplacing(true)}>
              {fix === "webhook" ? "Take over with the token…" : "Replace…"}
            </Button>
          </Row>
        )}
        <Row label="Disconnect Telegram" hint="Asks first.">
          <Button data-command="bot.manage" data-control="telegram-disconnect" className={styles.dangerAction} disabled={off} onClick={() => setAsking({ k: "disconnect", open: true })}>
            Disconnect…
          </Button>
        </Row>
      </Panel>
      <AlertDialog
        data-command="bot.manage"
        open={asking?.open ?? false}
        onOpenChange={(o) => !o && setAsking((a) => a && { ...a, open: false })}
        title={asking?.k === "disable" ? `Turn off ${name}?` : `Disconnect ${name}?`}
        description={
          writes.offline
            ? "The server is offline. Nothing is sent, now or later."
            : asking?.k === "disable"
              ? `${bot} stops answering in Telegram until you turn it on again. Its token and chats are kept.`
              : `${bot} stops answering in Telegram. ${DISCONNECT_NOTE} To connect again you need the token from BotFather.`
        }
        confirmLabel={asking?.k === "disable" ? "Turn off" : "Disconnect"}
        confirmDisabled={!writes.can("telegram")}
        onConfirm={async () => {
          await writes.send(asking?.k === "disable" ? { type: "editTelegram", bot, edit: { enabled: false } } : { type: "disconnectTelegram", bot });
          setPair(null);
          setProblem(null);
          toast.success(asking?.k === "disable" ? `${name} is off` : `${name} is disconnected`, undefined, aboutBot(bot));
        }}
      />
    </>
  );
}

type Extra = { take_over?: boolean; new_bot?: boolean };

function TokenForm({ label, submit, takeOver = false, off, busy, problem, onHeld, onSend, onCancel }: { label: string; submit: string; takeOver?: boolean; off: boolean; busy: boolean; problem: string | null; onHeld: (held: boolean) => void; onSend: (token: string, extra: Extra) => Promise<true | Refusal>; onCancel?: () => void }) {
  const [token, setToken] = useState("");
  const [why, setWhy] = useState<"webhook" | "other" | null>(null);
  const typed = token !== "";
  useEffect(() => {
    onHeld(typed);
    return () => onHeld(false);
  }, [typed, onHeld]);
  const ok = tokenLooksValid(token);
  const send = async (extra: Extra) => {
    if (!ok || off || busy) return;
    const r = await onSend(token.trim(), extra);
    if (r === true) return setToken("");
    setWhy(/different Telegram bot/i.test(r.said) ? "other" : /webhook/i.test(r.said) ? "webhook" : null);
  };
  const takes = takeOver || why === "webhook";
  return (
    <form
      data-command="bot.manage"
      className={own.token}
      data-sealed-form=""
      onSubmit={(e) => {
        e.preventDefault();
        void send(takes ? { take_over: true } : {});
      }}
    >
      <Input
        data-command="bot.manage"
        className={`${styles.input} ${styles.key} ${own.tokenInput}`}
        type="password"
        aria-label={label}
        placeholder="123456789:AA…"
        value={token}
        disabled={off || busy}
        aria-invalid={typed && !ok ? true : undefined}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setToken(e.target.value);
          setWhy(null);
        }}
      />
      <span className={styles.hint}>{typed && !ok ? "A token looks like 123456789:AA…: digits, a colon, then letters." : "It goes to your server only, is kept sealed there and is never shown again."}</span>
      {problem && <Alert>{problem}</Alert>}
      {takes && <p className={own.effect}>Something else receives this Telegram bot&apos;s messages now. Taking over ends that.</p>}
      {why === "other" && <p className={own.effect}>This token is another Telegram bot&apos;s. Switching drops the chats of the one before, and you pair again.</p>}
      <div className={own.buttons}>
        {why === "other" ? (
          <Button data-command="bot.manage" data-control="telegram-switch" variant="primary" disabled={off || !ok} busy={busy} onClick={() => void send({ new_bot: true })}>
            Switch to it
          </Button>
        ) : (
          <Button data-control="telegram-token" type="submit" variant="primary" disabled={off || !ok} busy={busy}>
            {takes ? "Take over" : submit}
          </Button>
        )}
        {onCancel && (
          <Button data-command="bot.manage" data-control="telegram-cancel" variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

function Pairing({ name, known, pair, off, busy, onNew, onDone }: { name: string; /** The server has an owner already: no other account can take the link. */ known: boolean; pair: Pair | null; off: boolean; busy: boolean; onNew: () => void; onDone?: () => void }) {
  const api = useAxe();
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const left = pair ? timeLeft(pair.expires, now) : null;
  const live = pair && left !== "expired";
  const again = (
    <Button data-command="bot.manage" data-control="telegram-pair" variant={live ? "secondary" : "primary"} disabled={off} busy={busy} onClick={onNew}>
      {live ? "New link" : "Make a link"}
    </Button>
  );
  const done = onDone && (
    <Button data-command="bot.manage" data-control="telegram-done" variant="ghost" onClick={onDone}>
      Done
    </Button>
  );
  return (
    <Panel aria-label="Pair your phone">
      <PanelHead label="Pair your phone" />
      {live ? (
        <div className={own.pairing} data-sealed-form="">
          <QrCode value={pair.url} label="Code to scan with your phone" />
          <div className={own.pairText}>
            <p className={own.effect}>Scan this with the phone that has your Telegram, then tap Start in the chat with {name}.</p>
            <span className={styles.hint}>For one use{left ? `, good for ${left}` : ""}. {known ? "Only the Telegram account that is paired already can use it." : "Whoever opens it first becomes the owner, so share it with nobody."}</span>
            <div className={own.buttons}>
              <Button data-command="app.leave" data-control="telegram-open" onClick={() => void api.openExternal(pair.url)}>
                Open here
              </Button>
              <Button data-command="clipboard.copy" data-control="telegram-copy" onClick={() => void api.copyText(pair.url).then((r) => (r.ok ? toast.success("Link copied") : toast.error("Could not copy the link")))}>
                Copy link
              </Button>
              {again}
              {done}
            </div>
          </div>
        </div>
      ) : (
        <div className={own.token}>
          <p className={own.effect}>{pair ? "The link is too old now." : `${name} does not know you yet. Make a link and open it on your phone.`}</p>
          <div className={own.buttons}>
            {again}
            {done}
          </div>
        </div>
      )}
    </Panel>
  );
}
