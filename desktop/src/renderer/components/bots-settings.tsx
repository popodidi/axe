/**
 * Settings → Bots: every bot in the side panel's order with what it does now
 * and what it runs on, a page per bot with its work on top, a page for each
 * thing of it that can be changed, the archived ones, and New bot.
 *
 * Changes go to the server at once and nothing is queued (`bot-writes.ts`).
 * What stops work or cannot be undone is asked first (`bot-actions.tsx`, or
 * on the page itself above its button). The long texts are edited from a copy
 * that is kept while the app runs: leaving the page loses nothing, and a bot
 * that changed the text meanwhile is never written over without the owner's
 * word.
 */
import { headerIcons } from "@axe-os/tokens";
import { archiveSummary, botNow, nodesEdit, nodesEffect, RUNTIME_CHANGE_NOTE, type ArchiveChange } from "@axe-os/client-core/bots";
import { cardState } from "@axe-os/client-core/channels";
import { heldBack } from "@axe-os/client-core/routing";
import { display } from "@axe-os/client-core/runtimes";
import { CHANGED } from "@axe-os/data-hub";
import { ActionMenu, Alert, AlertDialog, Button, IconShapes, Input, Panel, Select, useToast } from "@axe-os/ui";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { BotDetail, BotEdit } from "@axe-os/api-types";
import type { BotSummary, BotView } from "../../shared/api-types";
import { BOT_PARTS, type BotPart, type BotsPage } from "../../shared/settings-sections";
import { unwrap, useAxe } from "../api";
import { type Draft, draftKey, drafts, newBots } from "../bot-drafts";
import { aboutBot, mayNot, Refusal, type BotRight, type BotWrites } from "../bot-writes";
import { homeRuntimes, nodesOf, runtimeNamed, useBots, useLast, useOwn, useView, type BotsData, type OwnView } from "../bots-data";
import { decodeCost, usd } from "../canvas/presets/cost-preset";
import { useHudStore, type HudStore } from "../hud-store";
import { rowsOf, toneOf, useRuntimes, when, type RuntimeRow, type RuntimesData } from "../runtimes-data";
import { INITIAL, useConnection } from "../use-connection";
import { botIcons, menuItems, useBotActions, type BotActions } from "./bot-actions";
import { BotMonogram } from "./bot-monogram";
import { BotTelegram } from "./bot-telegram";
import { createProblem, EMPTY_BOT, NewBotForm, pickOf, works, type NewBotDraft } from "./new-bot";
import { Waiting } from "./runtime-login";
import { AddPage, LoginGate, useWrites } from "./runtimes-settings";
import { APPLIES, BackLabel, BackTo, Chevron, count, OfflineText, PageShell, pic, usePageFocus } from "./settings-page";
import own from "./runtimes-settings.module.css";
import styles from "./settings-dialog.module.css";
import bot from "./bots-settings.module.css";

const LIST: BotsPage = { k: "list" };
/** What a bot's menu does. */
const MENU: readonly BotRight[] = ["renameBot", "pauseBot", "resumeBot", "stopBot", "archiveBot"];

/** Makes or finds the owner's chat with `name` and shows it, ready to type. */
async function showChat(api: ReturnType<typeof useAxe>, store: HudStore, name: string) {
  const chat = await unwrap(api.hubAction({ type: "pairChat", bot: name }));
  const s = store.getState();
  s.open();
  s.setChat(chat.id);
  s.focusComposer(chat.id);
}

export type BotsPaneProps = {
  profile: string;
  active: boolean;
  /** What a profile not in use shows instead. */
  idle: ReactNode;
  target?: { page?: BotsPage };
  /** `target` was taken: it opens no page again. */
  onShown?: (target: { page?: BotsPage }) => void;
  /** Something is under way here that leaving would cut short. */
  onLogin?: (open: boolean) => void;
  /** Closes Settings: a chat is shown now. */
  onClose: () => void;
};

export function BotsPane({ profile, active, idle, target, onShown, onLogin, onClose }: BotsPaneProps) {
  const [page, setPage] = useState<BotsPage>(target?.page ?? LIST);
  const [shown, setShown] = useState(target);
  if (target !== shown) {
    setShown(target);
    if (target?.page) setPage(target.page);
  }
  useEffect(() => {
    if (target) onShown?.(target);
  }, [target, onShown]);
  // Another profile is in use now: nothing opened on this one goes to it.
  if (!active && page.k !== "list") setPage(LIST);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    onLogin?.(active && held);
    return () => onLogin?.(false);
  }, [active, held, onLogin]);

  const connected = useConnection().status === "connected";
  const data = useBots(profile, active);
  const runtimes = useRuntimes(profile, connected, active);
  const rows = rowsOf(runtimes.nodes, [...data.bots, ...data.archived]);
  const actions = useBotActions({
    profile,
    active,
    says: true,
    onRenamed: (from, to) => {
      setPage((p) => ("name" in p && p.name === from ? { ...p, name: to } : p));
    },
    onArchived: (name) => setPage((p) => ("name" in p && p.name === name ? LIST : p)),
  });
  const pane = useRef<HTMLDivElement>(null);
  // A new name is not another page.
  usePageFocus(pane, `${page.k} ${page.k === "part" ? page.part : ""}`);

  const shared: Shared = { profile, data, runtimes, rows, actions, writes: actions.writes, go: setPage, close: onClose };
  let body: ReactNode;
  if (!active)
    body = (
      <PageShell title="Bots" sub={ABOUT}>
        {idle}
      </PageShell>
    );
  else if (page.k === "new") body = <NewBotPage {...shared} onHeld={setHeld} />;
  else if (page.k === "archived") body = <ArchivedPage {...shared} />;
  else if (page.k === "detail" || page.k === "part") body = <BotPage key={page.name} {...shared} name={page.name} part={page.k === "part" ? page.part : null} onHeld={setHeld} />;
  else body = <ListPage {...shared} />;
  return (
    <div ref={pane} className={`${own.pane} ${bot.pane}`} data-page={page.k} data-testid="bots">
      {body}
      {active && actions.dialogs}
    </div>
  );
}

type Shared = {
  profile: string;
  data: BotsData;
  runtimes: RuntimesData;
  rows: RuntimeRow[];
  actions: BotActions;
  writes: BotWrites;
  go: (page: BotsPage) => void;
  close: () => void;
};
const ABOUT = "Who works for you, and what each one runs on";

// ---- the parts of a page -----------------------------------------------------

/** `leaves`: going back drops something typed here, so only the owner does. */
function Back({ children, to, leaves = false }: { children: string; to: () => void; leaves?: boolean }) {
  return leaves ? (
    <button type="button" data-command="bot.manage" data-control="bots-back" className={own.back} onClick={to}>
      <BackLabel>{children}</BackLabel>
    </button>
  ) : (
    <button type="button" data-command="bot.view" data-control="bots-back" className={own.back} onClick={to}>
      <BackLabel>{children}</BackLabel>
    </button>
  );
}

/** Why actions are off: the age of what is shown, or what the key may not do. `rights`: the ones of this page. */
function Off({ writes, since, rights }: { writes: BotWrites; since: number | null; rights: readonly BotRight[] }) {
  const refused = rights.filter((r) => writes.denied.has(r));
  if (writes.offline)
    return (
      <div className={styles.idle} role="status" data-testid="bots-offline">
        <OfflineText since={since} />
      </div>
    );
  if (refused.length > 0)
    return (
      <div className={styles.idle} role="status" data-testid="bots-denied">
        <span>{mayNot(refused)}</span>
      </div>
    );
  return null;
}

/** A node's title; two with the same one also show their ids. */
export function place(runtimes: RuntimesData, name: string): string {
  const title = runtimes.nodes.find((n) => n.name === name)?.title || name;
  return title !== name && runtimes.nodes.some((n) => n.name !== name && (n.title || n.name) === title) ? `${title} (${name.slice(0, 8)})` : title;
}

/** A runtime by name, its dot, and what is wrong with it. */
export function RunsOn({ row, name, short = false }: { row: RuntimeRow | undefined; name: string; short?: boolean }) {
  const wrong = row && (row.group === "offline" ? "its node is offline" : row.problem);
  const text = `${row?.title ?? display(name)}${!short && wrong ? ` · ${wrong}` : ""}`;
  return (
    <>
      <span className={own.dot} data-tone={row ? toneOf(row) : "idle"} aria-hidden="true" />
      <span className={bot.linkText} title={wrong ? `${row.title}: ${wrong}` : text}>
        {text}
      </span>
    </>
  );
}

// ---- the list ----------------------------------------------------------------

function ListPage(p: Shared) {
  const { data, writes, runtimes, rows, actions, go } = p;
  const many = runtimes.nodes.length > 1;
  return (
    <PageShell
      title="Bots"
      sub={ABOUT}
      actions={
        !writes.gone.has("createBot") && (
          <Button data-command="bot.view" data-control="bots-new" disabled={writes.offline} onClick={() => go({ k: "new" })}>
            + New bot
          </Button>
        )
      }
      foot={APPLIES}
    >
      <Off writes={writes} since={data.since} rights={MENU} />
      {data.loading ? (
        <Waiting testId="bots">Loading…</Waiting>
      ) : (
        <>
          {data.error && <Alert>{data.error}</Alert>}
          {data.bots.length === 0 && !data.error && <p className={styles.hint}>{data.connected ? "No bot yet. Make one to get started." : "Nothing to show."}</p>}
          {data.bots.length > 0 && (
            <ul className={own.card} aria-label="Bots">
              {data.bots.map((b) => {
                const now = botNow(b, data.runsOf(b.name), when);
                const node = nodesOf(b)[0];
                const facts = [now.text, now.since, many && node ? place(runtimes, node) : null].filter(Boolean).join(" · ");
                return (
                  <li key={b.name} className={own.line} data-bot={b.name}>
                    <BotMonogram name={b.name} size="rail" working={now.state === "working" && data.connected} />
                    <button type="button" data-command="bot.view" data-control="bot-open" className={own.open} title={b.name} onClick={() => go({ k: "detail", name: b.name })}>
                      <span className={own.name}>{b.name}</span>
                      <span className={own.facts}>{facts}</span>
                    </button>
                    <span className={bot.runs}>
                      <RunsOn row={runtimeNamed(homeRuntimes(b, rows, runtimes), b.agent)} name={b.agent} short />
                    </span>
                    <ActionMenu data-command="bot.manage" label={`Actions for ${b.name}`} items={menuItems(actions.items(b, "menu"))} />
                    <Chevron />
                  </li>
                );
              })}
            </ul>
          )}
          {data.archived.length > 0 && (
            <div className={own.card}>
              <button type="button" data-command="bot.view" data-control="bots-archived" className={bot.link} onClick={() => go({ k: "archived" })}>
                <span className={bot.linkLabel}>Archived</span>
                <span className={bot.linkValue}>
                  <span className={bot.linkText}>{data.archived.length}</span>
                  <Chevron />
                </span>
              </button>
            </div>
          )}
        </>
      )}
    </PageShell>
  );
}

const brought = (value: unknown) => {
  const c = value as Partial<ArchiveChange> | undefined;
  return c?.bot ? `${c.bot} is back. ${archiveSummary("unarchive", { schedules: [], services: [], ...c } as ArchiveChange)}` : "It is back";
};

function BringBack({ name, writes }: { name: string; writes: BotWrites }) {
  if (writes.gone.has("unarchiveBot")) return null;
  const id = `unarchive ${name}`;
  return (
    <Button data-command="bot.manage" data-control="bot-unarchive" aria-label={`Bring back ${name}`} disabled={!writes.can("unarchiveBot")} busy={writes.busy(id)} onClick={() => void writes.run(id, { type: "unarchiveBot", bot: name }, brought)}>
      Bring back
    </Button>
  );
}

function ArchivedPage({ data, writes, go }: Shared) {
  return (
    <PageShell back={<Back to={() => go(LIST)}>Bots</Back>} title="Archived" sub="They do nothing, and everything of theirs is kept" foot={APPLIES}>
      <Off writes={writes} since={data.since} rights={["unarchiveBot"]} />
      {data.archived.length === 0 ? (
        <p className={styles.hint}>{data.loading ? "Loading…" : "No bot is archived."}</p>
      ) : (
        <ul className={own.card} aria-label="Archived bots">
          {data.archived.map((b) => (
            <li key={b.name} className={own.line} data-bot={b.name}>
              <BotMonogram name={b.name} size="rail" />
              <button type="button" data-command="bot.view" data-control="bot-open" className={own.open} title={b.name} onClick={() => go({ k: "detail", name: b.name })}>
                <span className={own.name}>{b.name}</span>
                <span className={own.facts}>{botNow(b, [], when).text}</span>
              </button>
              <BringBack name={b.name} writes={writes} />
            </li>
          ))}
        </ul>
      )}
    </PageShell>
  );
}

// ---- a bot's page --------------------------------------------------------------

type OfBot = Shared & {
  b: BotSummary;
  view: OwnView;
  /** When what is shown was last true; null while connected. */
  since: number | null;
  /** Its rows of the runtimes on its home node. */
  mine: RuntimeRow[];
  back: () => void;
  onHeld: (held: boolean) => void;
};

function BotPage(p: Shared & { name: string; part: BotPart | null; onHeld: (held: boolean) => void }) {
  const { name, part, data, go, writes } = p;
  const live = useView({ kind: "bot.detail", bot: name });
  const last = useLast<BotView>(`${p.profile} bot ${name}`, live?.detail ?? undefined, data.connected);
  const view = useOwn(p.profile, last.value);
  const b = [...data.bots, ...data.archived].find((x) => x.name === name);
  const back = () => go(part ? { k: "detail", name } : b?.archived ? { k: "archived" } : LIST);
  const title = part ? BOT_PARTS.find(([k]) => k === part)![1] : name;
  const up = <Back to={back} leaves={part === "telegram"}>{part ? name : b?.archived ? "Archived" : "Bots"}</Back>;
  if (!b || !view || (part && b.archived))
    return (
      <PageShell back={up} title={title} sub="">
        <Off writes={writes} since={data.since} rights={[]} />
        {b?.archived && part ? (
          <p className={styles.hint}>{name} is archived. Bring it back to change it.</p>
        ) : data.connected && (data.error ?? (live?.status === "error" && b ? live.error : null)) ? (
          <Alert>{`${name} could not be read: ${data.error ?? live?.error}`}</Alert>
        ) : !b && !data.loading && data.connected ? (
          <p className={styles.hint}>This bot is not there any more.</p>
        ) : data.connected ? (
          <Waiting>Loading…</Waiting>
        ) : (
          <p className={styles.hint}>Nothing is known of it yet.</p>
        )}
      </PageShell>
    );
  const of: OfBot = { ...p, b, view, since: last.since, mine: homeRuntimes(b, p.rows, p.runtimes), back };
  switch (part) {
    case null:
      return <Overview {...of} up={up} />;
    case "runtime":
    case "backup":
      return <RuntimePart key={part} {...of} up={up} part={part} />;
    case "nodes":
      return <NodesPart {...of} up={up} />;
    case "identity":
    case "conduct":
      return <TextPart key={part} {...of} up={up} part={part} />;
    case "labels":
    case "repos":
      return <NamesPart key={part} {...of} up={up} part={part} />;
    case "telegram":
      return (
        <PageShell back={up} title="Telegram" sub={`Talk to ${name} from your phone`} foot={APPLIES}>
          <Off writes={writes} since={of.since} rights={["telegram"]} />
          <BotTelegram bot={name} channel={of.view.channels.find((c) => c.kind === "telegram") ?? null} writes={writes} onHeld={p.onHeld} />
        </PageShell>
      );
  }
}

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find(Boolean) ?? "";

const TELEGRAM = { none: "Not connected", pairing: "Waits to be paired", active: "Connected", error: "Not working", disabled: "Turned off" } as const;

/** What a bot runs on, a line each that opens the page to change it (`RuntimePart`): here and in Settings → Routing. */
export function RuntimeLinks({ d, mine, open }: { d: BotDetail; mine: readonly RuntimeRow[]; open: (part: "runtime" | "backup") => void }) {
  return (
    <>
      <PartLink label="Runtime" part="runtime" onOpen={() => open("runtime")}>
        <RunsOn row={runtimeNamed(mine, d.agent)} name={d.agent} />
      </PartLink>
      <PartLink label="Backup" part="backup" onOpen={() => open("backup")}>
        {d.backup ? <RunsOn row={runtimeNamed(mine, d.backup)} name={d.backup} /> : <Text text="" none="None" />}
      </PartLink>
    </>
  );
}

const Link = ({ go, name, ...line }: { label: string; part: BotPart; name: string; go: Shared["go"]; children: ReactNode }) => <PartLink {...line} onOpen={() => go({ k: "part", name, part: line.part })} />;
function PartLink({ label, part, onOpen, children }: { label: string; part: BotPart; onOpen: () => void; children: ReactNode }) {
  return (
    <button type="button" data-command="bot.view" data-control="bot-part" data-part={part} className={bot.link} onClick={onOpen}>
      <span className={bot.linkLabel}>{label}</span>
      <span className={bot.linkValue}>
        {children}
        <Chevron />
      </span>
    </button>
  );
}
const Text = ({ text, none }: { text: string; none: string }) => (
  <span className={bot.linkText} data-empty={text ? undefined : ""} title={text || undefined}>
    {text || none}
  </span>
);

function Overview(p: OfBot & { up: ReactNode }) {
  const { b, view, writes, actions, data, runtimes, mine, go } = p;
  const api = useAxe();
  const store = useHudStore();
  const toast = useToast();
  const [opening, setOpening] = useState(false);
  const d = view.bot;
  const runs = data.runsOf(b.name);
  const now = botNow(b, runs, when);
  const telegram = cardState(view.channels.find((c) => c.kind === "telegram"));
  const nodes = nodesOf(b);
  const home = runtimes.nodes.find((n) => n.name === nodes[0]);
  const resumes = b.state === "paused";
  const has = (r: BotRight) => !writes.gone.has(r);
  const openChat = async () => {
    setOpening(true);
    try {
      await showChat(api, store, b.name);
      p.close();
    } catch (e) {
      toast.error(`Could not open a chat with ${b.name}`, e instanceof Error ? e.message : String(e), aboutBot(b.name));
    } finally {
      setOpening(false);
    }
  };
  if (b.archived)
    return (
      <PageShell back={p.up} title={b.name} sub={now.text} actions={<BringBack name={b.name} writes={writes} />} foot={APPLIES}>
        <Off writes={writes} since={p.since} rights={["unarchiveBot"]} />
        <p className={styles.hint}>It does nothing while it is archived. Its notes, chats and history are kept.</p>
      </PageShell>
    );
  const menu = actions.items(b, "page");
  return (
    <PageShell
      back={p.up}
      title={b.name}
      sub={data.connected ? [now.text, now.since].filter(Boolean).join(" · ") : `Last known: ${now.text.toLowerCase()}`}
      actions={
        <>
          <Button data-command="bot.start" data-control="bot-open-chat" variant="ghost" disabled={writes.offline} busy={opening} onClick={() => void openChat()}>
            Open chat
          </Button>
          {has("stopBot") && b.live_run !== null && (
            <Button data-command="bot.manage" data-control="bot-stop" disabled={!writes.can("stopBot")} onClick={() => actions.ask("stop", b.name)}>
              {pic(botIcons.stop, "Stop run")}
            </Button>
          )}
          {resumes
            ? has("resumeBot") && (
                <Button data-command="bot.manage" data-control="bot-resume" variant="primary" disabled={!writes.can("resumeBot")} busy={writes.busy(`resume ${b.name}`)} onClick={() => void actions.resume(b.name)}>
                  {pic(botIcons.resume, "Resume")}
                </Button>
              )
            : has("pauseBot") && (
                <Button data-command="bot.manage" data-control="bot-pause" disabled={!writes.can("pauseBot")} onClick={() => actions.ask("pause", b.name)}>
                  {pic(botIcons.pause, "Pause")}
                </Button>
              )}
          {menu.length > 0 && <ActionMenu data-command="bot.manage" label={`More actions for ${b.name}`} items={menuItems(menu)} />}
        </>
      }
      foot={APPLIES}
    >
      <Off writes={writes} since={p.since} rights={[...MENU, "resetBot", "about"]} />
      <Work name={b.name} />
      <section className={own.group} aria-label="Runs on">
        <h3 className={own.groupHead}>Runs on</h3>
        <div className={`${own.card} ${bot.rows}`}>
          <RuntimeLinks d={d} mine={mine} open={(part) => go({ k: "part", name: b.name, part })} />
          {(nodes.length > 0 || b.allowed_nodes !== undefined) && (
            <Link label={nodes.length > 1 ? "Nodes" : "Node"} part="nodes" name={b.name} go={go}>
              <Text text={`${nodes.map((n) => place(runtimes, n)).join(", ")}${home && !home.online ? " · offline" : ""}`} none="None yet" />
            </Link>
          )}
        </div>
      </section>
      <section className={own.group} aria-label="About">
        <h3 className={own.groupHead}>About</h3>
        <div className={`${own.card} ${bot.rows}`}>
          <Link label="Identity" part="identity" name={b.name} go={go}>
            <Text text={firstLine(d.identity)} none="Not written yet" />
          </Link>
          <Link label="Conduct" part="conduct" name={b.name} go={go}>
            <Text text={firstLine(d.conduct)} none="Not written yet" />
          </Link>
          <Link label="Labels" part="labels" name={b.name} go={go}>
            <Text text={(d.labels ?? []).join(", ")} none="None" />
          </Link>
          <Link label="Repos" part="repos" name={b.name} go={go}>
            <Text text={(d.repos ?? []).join(", ")} none="None" />
          </Link>
          <Link label="Telegram" part="telegram" name={b.name} go={go}>
            <Text text={telegram === "none" ? "" : TELEGRAM[telegram]} none={TELEGRAM.none} />
          </Link>
          {has("about") && <Nudge d={d} writes={writes} />}
        </div>
      </section>
    </PageShell>
  );
}

/** "Next at 18:00" today, "Next Mon 09:00" later. */
const nextAt = (at: number) => `Next ${new Date(at * 1000).toDateString() === new Date().toDateString() ? "at " : ""}${when(at)}`;

/** What it has going: goals, services, routines and the week's cost. */
function Work({ name }: { name: string }) {
  const owner = `bot:${name}`;
  const goals = useView({ kind: "goals.list", bot: name });
  const services = useView({ kind: "services.list", owner });
  const routines = useView({ kind: "routines.list", owner });
  const cost = useView({ kind: "stats.cost", since: "7d", breakdown: "bot" });
  const known = (s: { status: string } | null) => s?.status === "ready";
  const active = (goals?.goals ?? []).filter((g) => g.state === "active").length;
  const all = services?.services ?? [];
  const running = all.filter((s) => s.status.state === "running").length;
  const next = (routines?.routines ?? []).filter((r) => r.enabled && !r.archived && r.next_at > 0).map((r) => r.next_at);
  const spent = decodeCost(cost?.data ?? null)?.breakdowns.bot?.find((r) => r.key === name || r.key === owner)?.cost ?? 0;
  const cells: [string, string | null][] = [
    ["Goals", known(goals) ? (active > 0 ? `${active} active` : "None") : null],
    ["Services", known(services) ? (all.length === 0 ? "None" : running > 0 ? `${running} running` : `${all.length} set up`) : null],
    ["Routines", known(routines) ? (next.length > 0 ? nextAt(Math.min(...next)) : "None") : null],
    ["Cost this week", known(cost) ? usd(spent) : null],
  ];
  return (
    <dl className={bot.stats} data-testid="bot-work">
      {cells.map(([label, value]) => (
        <div key={label} className={bot.stat}>
          <dt>{label}</dt>
          <dd title={value ?? undefined}>{value ?? "–"}</dd>
        </div>
      ))}
    </dl>
  );
}

const NUDGES = [300, 600, 1200, 1800, 3600];
const lasts = (s: number) => (s % 3600 === 0 ? count(s / 3600, "hour") : s % 60 === 0 ? `${s / 60} min` : `${s} s`);

function Nudge({ d, writes }: { d: BotDetail; writes: BotWrites }) {
  const id = `nudge ${d.name}`;
  const now = d.nudge_after_seconds;
  const all = [...new Set([...NUDGES, now])].filter((s) => s > 0).sort((a, b) => a - b);
  return (
    <div className={bot.nudge}>
      <span className={bot.linkLabel} title="In a run longer than this it is asked to hand the work to a task, so it can answer you again.">
        Long runs
      </span>
      <Select data-command="bot.manage" ariaLabel="Remind it in a long run" value={String(now)} disabled={!writes.can("about") || writes.busy(id)} options={all.map((s) => ({ value: String(s), label: `Reminder after ${lasts(s)}` }))} onChange={(v) => void writes.run(id, { type: "editBot", bot: d.name, edit: { nudge_after: `${v}s` } }, () => `Reminds ${d.name} after ${lasts(Number(v))}`)} />
    </div>
  );
}

/** Sends an edit from a page with a button of its own; a refusal stays beside it. */
function useSave(writes: BotWrites) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async (name: string, edit: BotEdit, said: string, expect?: Parameters<BotWrites["send"]>[0] extends infer A ? (A extends { type: "editBot"; expect?: infer E } ? E : never) : never): Promise<true | Refusal> => {
    setBusy(true);
    setProblem(null);
    try {
      await writes.send({ type: "editBot", bot: name, edit, ...(expect ? { expect } : {}) });
      toast.success(said, undefined, aboutBot(name));
      return true;
    } catch (e) {
      const r = e instanceof Refusal ? e : new Refusal(String(e), 0, "");
      if (r.status !== CHANGED) setProblem(r.message);
      return r;
    } finally {
      setBusy(false);
    }
  };
  return { busy, problem, save, clear: () => setProblem(null) };
}

// ---- runtime and backup --------------------------------------------------------

/** The one place that changes what a bot runs on; Settings → Routing opens it too. */
export function RuntimePart({ b, view, mine, runtimes, writes, since, back, up, part }: Pick<OfBot, "b" | "view" | "mine" | "runtimes" | "writes" | "since" | "back"> & { up: ReactNode; part: "runtime" | "backup" }) {
  const group = useId();
  const d = view.bot;
  const other = runtimeNamed(mine, (part === "runtime" ? d.backup : d.agent) ?? "")?.r.name;
  const set = part === "runtime" ? d.agent : (d.backup ?? "");
  const now = set ? (runtimeNamed(mine, set)?.r.name ?? set) : "";
  const [picked, setPicked] = useState<string | null>(null);
  const { busy, problem, save } = useSave(writes);
  const value = picked ?? now;
  const usable = mine.filter((r) => !r.r.pending);
  // The server changes no runtime under a run.
  const working = part === "runtime" && b.live_run !== null;
  const off = !writes.can("runtime") || busy;
  const home = nodesOf(b)[0];
  const title = (v: string) => usable.find((r) => r.r.name === v)?.title ?? display(v);
  // With a more exact rule for the bot the server compares with that one's runtimes, and takes some choices without changing anything.
  const held = (v: string) => v !== now && heldBack(view.served, part, v, d.backup ?? null);
  const stuck = part === "backup" && held("") ? ["None"] : [];
  stuck.push(...usable.filter((r) => held(r.r.name)).map((r) => r.title));
  const submit = async () => {
    const done = await save(b.name, part === "runtime" ? { agent: value } : { backup: value || "none" }, part === "runtime" ? `${b.name} runs on ${title(value)}` : value ? `${title(value)} stands in for ${b.name}` : `${b.name} has no backup`);
    if (done === true) back();
  };
  const choice = (v: string, content: ReactNode, disabled = false) => (
    <label key={v || "none"} className={bot.choice} data-off={disabled || off || undefined}>
      <input data-command="bot.manage" type="radio" name={group} value={v} checked={value === v} disabled={disabled || off} onChange={() => setPicked(v)} />
      {content}
    </label>
  );
  return (
    <PageShell
      back={up}
      title={part === "runtime" ? "Runtime" : "Backup"}
      sub={part === "runtime" ? `What ${b.name} thinks with${home ? `, on ${place(runtimes, home)}` : ""}` : `Used while ${b.name}'s runtime cannot work`}
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>{part === "runtime" ? RUNTIME_CHANGE_NOTE : "Its session starts fresh on the backup, and again on the way back."}</span>
          {!writes.gone.has("runtime") && (
            <Button data-command="bot.manage" data-control="bot-runtime-save" variant="primary" disabled={!writes.can("runtime") || working || value === now || held(value)} busy={busy} onClick={() => void submit()}>
              {part === "runtime" ? "Change runtime" : "Change backup"}
            </Button>
          )}
        </div>
      }
    >
      <Off writes={writes} since={since} rights={["runtime"]} />
      {working && <p className={styles.hint}>{b.name} is working right now. Its runtime can change when it is done, or once you stop its run.</p>}
      {problem && <Alert>{problem}</Alert>}
      {stuck.length > 0 && <p className={styles.hint}>{`${stuck.join(" and ")} cannot be chosen here while a rule for only some of ${b.name}'s runs names other runtimes. Remove that rule under Routing first.`}</p>}
      {usable.length === 0 && <p className={styles.hint}>{runtimes.loading ? "Loading…" : "Its node has no runtime to choose from."}</p>}
      <div className={`${own.card} ${bot.rows}`} role="radiogroup" aria-label={part === "runtime" ? "Runtime" : "Backup"}>
        {part === "backup" && choice("", <span className={bot.choiceText}>None</span>, held(""))}
        {now && !usable.some((r) => r.r.name === now) && choice(now, <span className={bot.choiceText}>{`${display(now)} · not on this node`}</span>, true)}
        {usable.map((r) =>
          choice(
            r.r.name,
            <>
              <span className={bot.choiceText}>
                <span className={own.name}>{r.title}</span>
                <span className={own.facts}>{[r.group === "offline" ? "its node is offline" : r.group === "off" ? "turned off" : (r.problem ?? "Ready"), ...(r.r.name === other ? [part === "runtime" ? "its backup now" : "its runtime now"] : [])].join(" · ")}</span>
              </span>
              <span className={own.dot} data-tone={toneOf(r)} aria-hidden="true" />
            </>,
            (r.group === "off" || held(r.r.name) || (part === "backup" && r.r.name === other)) && r.r.name !== now,
          ),
        )}
      </div>
    </PageShell>
  );
}

// ---- nodes ---------------------------------------------------------------------

function NodesPart({ b, view, rows, runtimes, data, writes, since, back, up }: OfBot & { up: ReactNode }) {
  const group = useId();
  const before = nodesOf(b);
  const services = useView({ kind: "services.list", owner: `bot:${b.name}` });
  const [picked, setPicked] = useState<{ home: string; also: readonly string[] } | null>(null);
  const [asking, setAsking] = useState(false);
  const { busy, problem, save } = useSave(writes);
  // An older server knows one node per bot.
  const many = b.allowed_nodes !== undefined;
  const { home, also } = picked ?? { home: before[0] ?? "", also: before.slice(1) };
  const after = [home, ...before.filter((n) => n !== home && also.includes(n)), ...also.filter((n) => n !== home && !before.includes(n))].filter(Boolean);
  const same = after.length === before.length && after.every((n, i) => n === before[i]) || (after[0] === before[0] && after.length === before.length && after.every((n) => before.includes(n)));
  const names = (all: readonly string[]) => all.map((n) => place(runtimes, n));
  const effect = nodesEffect(
    b,
    before,
    after,
    (services?.services ?? []).map((s) => ({ name: s.name, node: (s.node ?? s.status.dispatcher ?? before[0] ?? "").replace(/^node:/, "") })),
    data.runsOf(b.name),
    (n) => place(runtimes, n),
  );
  // What a node left behind stops is known before it can be left.
  const unknown = effect !== null && services?.status !== "ready";
  const agent = view.bot.agent;
  const lacks = (n: string) => {
    const there = rows.filter((r) => r.node.name === n);
    return there.length > 0 && !runtimeNamed(there, agent);
  };
  const missing = after.filter((n) => !before.includes(n) && lacks(n));
  const off = !writes.can("nodes") || busy;
  const all = [...runtimes.nodes.map((n) => ({ name: n.name, title: place(runtimes, n.name), online: n.online })), ...before.filter((n) => !runtimes.nodes.some((x) => x.name === n)).map((n) => ({ name: n, title: n, online: false }))].filter((n) => n.name);
  const send = () => save(b.name, nodesEdit(before, after), after[0] === before[0] ? `${b.name} may run on ${names(after).join(", ")}` : `${b.name} lives on ${place(runtimes, after[0]!)} now`);
  const submit = async () => {
    if (effect) return setAsking(true);
    if ((await send()) === true) back();
  };
  return (
    <PageShell
      back={up}
      title="Nodes"
      sub={`Where ${b.name} lives${many ? ", and where else it may work" : ""}`}
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>{same ? "Its files and its session are on the node it lives on." : (effect && "Asks first: this stops or resets something.") || "Nothing stops."}</span>
          {!writes.gone.has("nodes") && (
            <Button data-command="bot.manage" data-control="bot-nodes-save" variant="primary" disabled={!writes.can("nodes") || same || missing.length > 0 || unknown} busy={busy} onClick={() => void submit()}>
              {effect ? "Move…" : "Save"}
            </Button>
          )}
        </div>
      }
    >
      <Off writes={writes} since={since} rights={["nodes"]} />
      {problem && <Alert>{problem}</Alert>}
      {unknown && services?.status === "error" && <Alert>{`${b.name}'s services could not be read, so what this would stop is not known. Try again in a moment.`}</Alert>}
      {missing.length > 0 && <Alert>{`${names(missing).join(" and ")} ${missing.length === 1 ? "has" : "have"} no ${display(agent)}. Add it there first, under Runtimes.`}</Alert>}
      <div className={`${own.card} ${bot.rows}`} role="group" aria-label="Nodes">
        {all.map((n) => (
          <div key={n.name} className={bot.nodeRow}>
            <label className={bot.choice} data-off={off || undefined}>
              <input data-command="bot.manage" type="radio" name={group} aria-label={`Lives on ${n.title}`} checked={home === n.name} disabled={off} onChange={() => setPicked({ home: n.name, also: also.filter((x) => x !== n.name) })} />
              <span className={bot.choiceText}>
                <span className={own.name}>{n.title}</span>
                <span className={own.facts}>{[home === n.name ? "Lives here" : null, n.online ? "Connected" : "Offline"].filter(Boolean).join(" · ")}</span>
              </span>
            </label>
            {many && home !== n.name && (
              <label className={bot.also}>
                <input data-command="bot.manage" type="checkbox" aria-label={`May also work on ${n.title}`} checked={also.includes(n.name)} disabled={off} onChange={(e) => setPicked({ home, also: e.target.checked ? [...also, n.name] : also.filter((x) => x !== n.name) })} />
                Also here
              </label>
            )}
          </div>
        ))}
      </div>
      <AlertDialog
        data-command="bot.manage"
        open={asking && effect !== null}
        onOpenChange={(o) => !o && setAsking(false)}
        title={after[0] === before[0] ? `Take ${b.name} off ${names(before.filter((n) => !after.includes(n))).join(" and ")}?` : `Move ${b.name} to ${place(runtimes, after[0] ?? "")}?`}
        description={writes.offline ? "The server is offline. Nothing is sent, now or later." : (effect ?? "")}
        confirmLabel={after[0] === before[0] ? "Take it off" : "Move"}
        confirmDisabled={!writes.can("nodes") || unknown}
        onConfirm={async () => {
          const r = await send();
          if (r !== true) throw r;
          back();
        }}
      />
    </PageShell>
  );
}

// ---- identity and conduct --------------------------------------------------------

/** The server's limit, in bytes. */
const TEXT_MAX = 16 * 1024;
const WHAT = {
  identity: { sub: "Who it is and what it is for", hint: "It reads this at the start of every run." },
  conduct: { sub: "The rules it keeps to", hint: "What it always or never does, and when it asks you." },
} as const;

function TextPart({ profile, b, view, writes, since, back, up, part }: OfBot & { up: ReactNode; part: "identity" | "conduct" }) {
  const key = draftKey(profile, b.name, part);
  const theirs = view.bot[part];
  const [draft, setShown] = useState<Draft | undefined>(() => drafts.get(key));
  const { busy, problem, save } = useSave(writes);
  const set = (d: Draft | undefined) => {
    if (d) drafts.set(key, d);
    else drafts.delete(key);
    setShown(d);
  };
  const text = draft?.text ?? theirs;
  // Nothing of the owner's is lost by taking the text of the server.
  const mine = !!draft && draft.text !== theirs;
  const changed = mine && draft.base !== theirs;
  const long = new TextEncoder().encode(text).length > TEXT_MAX;
  const area = useRef<HTMLTextAreaElement>(null);
  const submit = async () => {
    if (!draft) return;
    const r = await save(b.name, { [part]: draft.text }, `${b.name}'s ${part} is saved`, { [part]: draft.base });
    if (r !== true) return;
    set(undefined);
    back();
  };
  return (
    <PageShell
      back={up}
      title={part === "identity" ? "Identity" : "Conduct"}
      sub={WHAT[part].sub}
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>{long ? "Too long: at most 16 KB." : changed ? "Choose which text to go on with." : mine ? "Not saved yet. It stays here until you save or discard it." : WHAT[part].hint}</span>
          {!writes.gone.has("about") && (
            <span className={bot.buttons}>
              {mine && (
                <Button data-command="bot.manage" data-control="bot-text-discard" variant="ghost" disabled={busy} onClick={() => set(undefined)}>
                  Discard
                </Button>
              )}
              <Button data-command="bot.manage" data-control="bot-text-save" variant="primary" disabled={!writes.can("about") || !mine || changed || long} busy={busy} onClick={() => void submit()}>
                Save
              </Button>
            </span>
          )}
        </div>
      }
    >
      <Off writes={writes} since={since} rights={["about"]} />
      {problem && <Alert>{problem}</Alert>}
      {changed && (
        <div className={bot.changed} role="alert" data-testid="bot-text-changed">
          <span className={bot.changedTitle}>This text was changed while you were writing. Now it says:</span>
          <pre className={bot.theirs} tabIndex={0} aria-label="The text now">
            {theirs || "(empty)"}
          </pre>
          <div className={bot.buttons}>
            <Button
              data-command="bot.manage"
              data-control="bot-text-theirs"
              disabled={busy}
              onClick={() => {
                set(undefined);
                area.current?.focus();
              }}
            >
              Use that one
            </Button>
            <Button
              data-command="bot.manage"
              data-control="bot-text-mine"
              disabled={busy}
              onClick={() => {
                set({ base: theirs, text });
                area.current?.focus();
              }}
            >
              Keep mine
            </Button>
          </div>
        </div>
      )}
      <textarea
        ref={area}
        data-command="bot.manage"
        className={bot.text}
        aria-label={part === "identity" ? "Identity" : "Conduct"}
        value={text}
        readOnly={busy || writes.gone.has("about") || writes.denied.has("about")}
        spellCheck
        onChange={(e) => {
          const next = e.target.value;
          const base = draft?.base ?? theirs;
          set(next === base && base === theirs ? undefined : { base, text: next });
        }}
      />
    </PageShell>
  );
}

// ---- labels and repos ------------------------------------------------------------

const NAMES = {
  labels: { title: "Labels", one: "label", sub: "What it is about: docs and skills for a label reach it", none: "No label yet.", placeholder: "shop" },
  repos: { title: "Repos", one: "repo", sub: "The code it has at hand in every run", none: "No repo yet.", placeholder: "web-shop" },
} as const;

function NamesPart({ b, view, writes, since, up, part }: OfBot & { up: ReactNode; part: "labels" | "repos" }) {
  const w = NAMES[part];
  const all = (part === "labels" ? view.bot.labels : view.bot.repos) ?? [];
  const [typed, setTyped] = useState("");
  const { busy, problem, save, clear } = useSave(writes);
  const [lost, setLost] = useState(false);
  const off = !writes.can("names") || busy;
  const name = typed.trim();
  const edit = async (to: { add?: string; remove?: string }) => {
    setLost(false);
    const next = to.add ? [...all, to.add] : all.filter((x) => x !== to.remove);
    const said = to.add ? `${to.add} added` : `${to.remove} removed`;
    const r = part === "labels" ? await save(b.name, to.add ? { add_labels: [to.add] } : { remove_labels: [to.remove!] }, said) : await save(b.name, { repos: next }, said, { repos: all });
    if (r === true) {
      // The next one may be typed already.
      if (to.add) setTyped((t) => (t.trim() === to.add ? "" : t));
    } else setLost(r.status === CHANGED);
  };
  return (
    <PageShell back={up} title={w.title} sub={w.sub} foot={APPLIES}>
      <Off writes={writes} since={since} rights={["names"]} />
      {problem && <Alert>{problem}</Alert>}
      {lost && <Alert>The list was changed meanwhile, so nothing was written. It is up to date now: try again.</Alert>}
      {all.length === 0 ? (
        <p className={styles.hint}>{w.none}</p>
      ) : (
        <ul className={bot.chips} aria-label={w.title}>
          {all.map((x) => (
            <li key={x} className={bot.chip}>
              <span className={bot.chipText} title={x}>
                {x}
              </span>
              {!writes.gone.has("names") && (
                <button data-command="bot.manage" data-control="bot-name-remove" type="button" aria-label={`Remove ${x}`} disabled={off} onClick={() => void edit({ remove: x })}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <IconShapes icon={headerIcons.close} />
                  </svg>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!writes.gone.has("names") && (
        <Panel aria-label={`Add a ${w.one}`}>
          <form
            data-command="bot.manage"
            className={bot.add}
            onSubmit={(e) => {
              e.preventDefault();
              if (name && !off && !all.includes(name)) void edit({ add: name });
            }}
          >
            <Input
              data-command="bot.manage"
              className={styles.input}
              aria-label={`New ${w.one}`}
              placeholder={w.placeholder}
              value={typed}
              disabled={!writes.can("names")}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setTyped(e.target.value);
                clear();
              }}
            />
            <Button data-control="bot-name-add" type="submit" disabled={off || !name || all.includes(name)} busy={busy}>
              Add
            </Button>
          </form>
        </Panel>
      )}
    </PageShell>
  );
}

// ---- a new one -------------------------------------------------------------------

function NewBotPage({ profile, data, runtimes, rows, writes, go, close, onHeld }: Shared & { onHeld: (held: boolean) => void }) {
  const api = useAxe();
  const store = useHudStore();
  const toast = useToast();
  const conn = useConnection();
  const form = useId();
  const name = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<NewBotDraft>(() => newBots.get(profile) ?? EMPTY_BOT);
  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The page of Runtimes that gets one ready. */
  const [login, setLogin] = useState<{ k: "add" } | { k: "login"; name: string; node: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const loginWrites = useWrites(writes.offline);
  const held = login?.k === "login" || adding;
  useEffect(() => {
    onHeld(held);
    return () => onHeld(false);
  }, [held, onHeld]);
  useEffect(() => {
    // After the page has taken the focus to its title.
    if (login) return;
    const t = setTimeout(() => name.current?.focus());
    return () => clearTimeout(t);
  }, [login]);
  const set = (d: NewBotDraft) => {
    newBots.set(profile, d);
    setDraft(d);
    setFailed(null);
  };
  const back = () => {
    setLogin(null);
    setAdding(false);
  };
  if (login)
    return (
      <BackTo.Provider value="New bot">
        {login.k === "add" ? (
          <AddPage onGoing={setAdding} data={runtimes} writes={loginWrites} connected={!writes.offline} onBack={back} />
        ) : (
          <LoginGate name={login.name} node={login.node} data={runtimes} row={rows.find((r) => r.r.name === login.name && r.node.name === login.node)} writes={loginWrites} known={conn !== INITIAL} connected={!writes.offline} onBack={back} />
        )}
      </BackTo.Provider>
    );
  const { bot: made } = pickOf(draft, runtimes.nodes, rows);
  const none = !runtimes.loading && !writes.offline && !rows.some(works);
  const waiting = rows.filter((r) => r.fix === "login" && r.node.online && r.r.logins.length + r.r.login_providers.length > 0);
  const create = async () => {
    if (!made || busy || !writes.can("createBot")) return;
    setBusy(true);
    setFailed(null);
    try {
      await writes.send({ type: "createBot", bot: made });
    } catch (e) {
      const said = e instanceof Refusal ? e.said : "";
      const text = createProblem(said || (e instanceof Error ? e.message : String(e)), made.name);
      if (/is taken/.test(text)) setRefused({ name: made.name, text });
      else setFailed(e instanceof Refusal && (e.status === 0 || e.status === 403) ? e.message : text);
      setBusy(false);
      return;
    }
    newBots.delete(profile);
    toast.success(`${made.name} is ready`, undefined, aboutBot(made.name));
    try {
      await showChat(api, store, made.name);
      close();
    } catch (e) {
      toast.error(`Could not open a chat with ${made.name}`, e instanceof Error ? e.message : String(e), aboutBot(made.name));
      go({ k: "detail", name: made.name });
    }
  };
  return (
    <PageShell
      back={<Back to={() => go(LIST)}>Bots</Back>}
      title="New bot"
      sub="Its chat opens as soon as it is made"
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>Telegram, labels and rules can wait. They are on the bot&apos;s page.</span>
          <span className={bot.buttons}>
            <Button
              data-command="bot.manage"
              data-control="new-bot-cancel"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                newBots.delete(profile);
                go(LIST);
              }}
            >
              Cancel
            </Button>
            <Button data-command="bot.manage" data-control="new-bot-create" type="submit" form={form} variant="primary" disabled={!made || !writes.can("createBot") || writes.gone.has("createBot")} busy={busy}>
              Create bot
            </Button>
          </span>
        </div>
      }
    >
      <Off writes={writes} since={data.since} rights={["createBot"]} />
      {failed && <Alert>{failed}</Alert>}
      <Panel aria-label="New bot">
        <NewBotForm data-command="bot.manage" id={form} draft={draft} onChange={set} nodes={runtimes.nodes} rows={rows} problem={refused?.name === draft.name.trim() ? refused.text : null} busy={busy} nameRef={name} onSubmit={() => void create()} />
      </Panel>
      {none && (
        <Panel aria-label="No runtime is ready" data-testid="new-bot-login">
          <div className={bot.token}>
            <p className={bot.effect}>No runtime is ready, and a bot needs one to work. What you typed stays here.</p>
            <div className={bot.buttons}>
              {waiting.map((r) => (
                <Button key={r.id} data-command="runtime.manage" data-control="runtime-login" variant="primary" disabled={loginWrites.off} onClick={() => setLogin({ k: "login", name: r.r.name, node: r.node.name })}>
                  Log in {r.title}
                </Button>
              ))}
              <Button data-command="runtime.view" data-control="runtime-add" disabled={loginWrites.off} onClick={() => setLogin({ k: "add" })}>
                Add runtime…
              </Button>
            </div>
          </div>
        </Panel>
      )}
    </PageShell>
  );
}
