/**
 * Settings → Routing: which runtime does which work, which one takes over,
 * and why. The rules for tasks in the order the server applies them, what
 * each bot runs on, a page to add a rule, and the server's own explanation
 * for one bot or task.
 *
 * What a bot runs on is changed on the same page as in Settings → Bots
 * (`RuntimePart`). Which rule decides, and what can take the work now, is
 * never worked out here: `Explain` shows what the server says. A rule has no
 * edit on the server: a changed one is added before the old one goes, so no
 * work is ever without it. One the form could not make again is shown whole
 * and can only be removed.
 */
import { display } from "@axe-os/client-core/runtimes";
import {
  afterRemoval,
  because,
  CHANNELS,
  conditions,
  editable,
  explainFrom,
  forBots,
  matchWords,
  names,
  neverUsed,
  NO_RULE,
  overtakes,
  ownRule,
  removeRuleAsk,
  sameMatch,
  uncovered,
  uncoveredText,
  usesWords,
  entryWords,
  WORKLOADS,
  type Explained,
  type Listed,
  type RuleChannel,
  type Worker,
} from "@axe-os/client-core/routing";
import type { Rule, RuleMatch, RuleUse } from "@axe-os/api-types";
import { nodeIdOf, placementFrom, ActionMenu, Alert, AlertDialog, Button, Input, Select, useToast, type ActionItem, type PlacementView, type TupleItem } from "@axe-os/ui";
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { BotView } from "../../shared/api-types";
import type { PlacementOf } from "../../shared/ipc";
import type { RoutingPage, SettingsPage } from "../../shared/settings-sections";
import { useAxe } from "../api";
import { useBotWrites } from "../bot-writes";
import { homeRuntimes, nodesOf, useBots, useLast, useOwn, useRules, useView, type BotsData } from "../bots-data";
import { useTopicRead } from "../hub-client";
import { ABOUT_RULES, mayNotRule, useRuleWrites, type RuleRight, type RuleWrites } from "../routing-writes";
import { rowsOf, useRuntimes, type RuntimeRow, type RuntimesData } from "../runtimes-data";
import { Refusal, sentence } from "../server-writes";
import { useConnection } from "../use-connection";
import { place } from "@axe-os/client-core/runtime-rows";
import { RuntimeLinks, RuntimePart } from "./bots-settings";
import { Waiting } from "./runtime-login";
import { BackLabel, Chevron, OfflineText, PageShell, usePageFocus } from "./settings-page";
import { Row } from "./settings-parts";
import bot from "./bots-settings.module.css";
import own from "./runtimes-settings.module.css";
import route from "./routing-settings.module.css";
import styles from "./settings-dialog.module.css";

const LIST: RoutingPage = { k: "list" };
/** As many bots as the list shows before it is asked for all. */
const SOME = 3;
/** As many tasks as a search shows. */
const TASKS = 20;
const NEXT = <span className={styles.hint}>If the first runs out, the next one takes over</span>;

export type RoutingPaneProps = {
  profile: string;
  active: boolean;
  /** What a profile not in use shows instead. */
  idle: ReactNode;
  target?: { page?: RoutingPage };
  /** `target` was taken: it opens no page again. */
  onShown?: (target: { page?: RoutingPage }) => void;
  /** Another section's page: a runtime that needs a fix. */
  onOpen: (at: SettingsPage) => void;
};

type Shared = {
  profile: string;
  /** In the order the server applies them; undefined: not known yet. */
  rules: readonly Rule[] | undefined;
  /** Why they could not be read. */
  error: string | null;
  since: number | null;
  data: BotsData;
  runtimes: RuntimesData;
  rows: RuntimeRow[];
  listed: Listed[];
  /** Every node has said what runs on it: what is missing can be told. */
  complete: boolean;
  writes: RuleWrites;
  go: (page: RoutingPage) => void;
  open: RoutingPaneProps["onOpen"];
  remove: (rule: Rule) => void;
  words: (uses: readonly RuleUse[]) => string;
};

export function RoutingPane({ profile, active, idle, target, onShown, onOpen }: RoutingPaneProps) {
  const [page, setPage] = useState<RoutingPage>(target?.page ?? LIST);
  const [shown, setShown] = useState(target);
  if (target !== shown) {
    setShown(target);
    if (target?.page) setPage(target.page);
  }
  useEffect(() => {
    if (target) onShown?.(target);
  }, [target, onShown]);
  const [asked, setAsked] = useState<{ rule: Rule; shown: boolean } | null>(null);
  const [all, setAll] = useState(false);
  // Another profile is in use now: nothing opened on this one goes to it.
  if (!active) {
    if (page.k !== "list") setPage(LIST);
    if (asked) setAsked(null);
  }
  const connected = useConnection().status === "connected";
  const data = useBots(profile, active);
  const runtimes = useRuntimes(profile, connected, active);
  const rows = rowsOf(runtimes.nodes, [...data.bots, ...data.archived]);
  const read = useRules(profile, active);
  const writes = useRuleWrites(profile);
  const listed = rows.filter((r) => !r.r.pending && r.group !== "off").map((r): Listed => ({ name: r.r.name, harness: r.r.harness, title: r.title, node: r.node.name, ready: r.group === "working", foreign: r.r.harness === "claude-code" && (r.r.providers ?? []).length > 0 }));
  const complete = !runtimes.loading && runtimes.nodes.length > 0 && runtimes.nodes.every((n) => n.view);

  const pane = useRef<HTMLDivElement>(null);
  usePageFocus(pane, JSON.stringify(page));
  const shared: Shared = {
    profile,
    rules: read.rules,
    error: read.error,
    since: read.since ?? data.since,
    data,
    runtimes,
    rows,
    listed,
    complete,
    writes,
    go: setPage,
    open: onOpen,
    remove: (rule) => setAsked({ rule, shown: true }),
    words: (uses) => usesWords(uses, complete ? listed : [], (n) => place(runtimes, n)),
  };
  let body: ReactNode;
  if (!active)
    body = (
      <PageShell title="Routing" sub={ABOUT}>
        {idle}
      </PageShell>
    );
  else if (page.k === "add") body = <AddPage key={page.from ?? (page.rest ? "rest" : "new")} {...shared} from={page.from} rest={page.rest === true} />;
  else if (page.k === "bot" || page.k === "choice") body = <BotPage key={page.name} {...shared} name={page.name} part={page.k === "choice" ? page.part : null} />;
  else if (page.k === "check") body = page.task === undefined ? <CheckPage {...shared} /> : <TaskPage key={page.task} {...shared} task={page.task} />;
  else body = <ListPage {...shared} all={all} onAll={() => setAll(true)} />;
  return (
    <div ref={pane} className={`${own.pane} ${bot.pane}`} data-page={page.k} data-testid="routing">
      {body}
      {active && asked && <RemoveDialog key={asked.rule.id} {...shared} {...asked} then={read.rules?.some((r) => r.id === asked.rule.id) ? read.rules : [asked.rule, ...(read.rules ?? [])]} onClose={() => setAsked((a) => a && { ...a, shown: false })} />}
    </div>
  );
}
const ABOUT = "Which runtime does which work";

// ---- the parts of a page -----------------------------------------------------

/** `leaves`: going back drops something chosen here, so only the owner does. */
function Back({ children, to, leaves = false }: { children: string; to: () => void; leaves?: boolean }) {
  return leaves ? (
    <button type="button" data-command="routing.manage" data-control="routing-back" className={own.back} onClick={to}>
      <BackLabel>{children}</BackLabel>
    </button>
  ) : (
    <button type="button" data-command="routing.view" data-control="routing-back" className={own.back} onClick={to}>
      <BackLabel>{children}</BackLabel>
    </button>
  );
}

/** Why actions are off: the age of what is shown, or what the key may not do. `rights`: the ones of this page. */
function Off({ writes, since, rights }: { writes: RuleWrites; since: number | null; rights: readonly RuleRight[] }) {
  const refused = rights.filter((r) => writes.denied.has(r));
  if (writes.offline)
    return (
      <div className={styles.idle} role="status" data-testid="routing-offline">
        <OfflineText since={since} />
      </div>
    );
  if (refused.length > 0)
    return (
      <div className={styles.idle} role="status" data-testid="routing-denied">
        <span>{mayNotRule(refused)}</span>
      </div>
    );
  return null;
}

/** What a rule is for: a word and a chip per condition. */
const Match = ({ match }: { match: RuleMatch }) => (
  <span className={route.words}>
    {conditions(match).map((c) => (
      <Fragment key={c.key}>
        <span>{c.word}</span>{" "}
        <span className={route.value} title={c.value}>
          {c.value}
        </span>{" "}
      </Fragment>
    ))}
    {Object.values(match).every((v) => !v) && <span>Everything else</span>}
  </span>
);

/** A rule's list in order: `Claude 1 then Codex 1`. */
function Uses({ uses, listed, complete, runtimes, last }: Pick<Shared, "listed" | "complete" | "runtimes"> & { uses: readonly RuleUse[]; /** What comes after it. */ last?: string }) {
  return (
    <span className={route.uses} data-testid="rule-uses">
      {uses.map((u, i) => {
        const w = entryWords(u, listed, (n) => place(runtimes, n));
        return (
          <Fragment key={i}>
            {i > 0 && <span className={route.then}>then</span>}{" "}
            <span className={route.use} data-missing={(complete && w.missing) || undefined} title={complete && w.missing ? "No node has it" : undefined}>
              {w.text}
              {w.more && <span className={route.more}>{` ${w.more}`}</span>}
            </span>{" "}
          </Fragment>
        );
      })}
      {last && (
        <>
          <span className={route.then}>then</span> <span className={route.use}>{last}</span>
        </>
      )}
    </span>
  );
}

/** What is wrong with a list as it stands, or null. `where`: whose runtimes `listed` are. */
function unready(uses: readonly RuleUse[], listed: readonly Listed[], complete: boolean, where = "No node has"): string | null {
  if (!complete) return null;
  const mine = listed.filter((r) => uses.some((u) => names(u, r)));
  if (mine.length === 0) return `${where} ${uses.length === 1 ? "this runtime" : "any of these"}`;
  return mine.some((r) => r.ready) ? null : uses.length === 1 ? "Not ready now" : "None of these is ready now";
}

const lower = (s: string) => `${s[0]!.toLowerCase()}${s.slice(1)}`;

/** A rule as a line, with what can be done to it. */
function RuleLine(p: Shared & { rule: Rule; note?: string | null }) {
  const { rule, rules, listed, complete, writes, go, remove, note } = p;
  const dead = neverUsed(rule, rules ?? []);
  const wrong = dead ? null : unready(rule.use, listed, complete);
  const has = (r: RuleRight) => !writes.gone.has(r);
  const items: ActionItem[] = [
    ...(has("add") && has("remove") && !dead && editable(rule, listed) ? [{ label: "Change…", disabled: !writes.can("add") || !writes.can("remove"), onSelect: () => go({ k: "add", from: rule.id }) }] : []),
    ...(has("remove") ? [{ label: "Remove…", danger: true, disabled: !writes.can("remove"), onSelect: () => remove(rule) }] : []),
  ];
  const facts = [dead, note, rule.owner ? `Made by ${rule.owner.replace(/^bot:/, "")}` : null].filter(Boolean).join(" · ");
  return (
    <li className={route.line} data-rule={rule.id}>
      <span className={route.who}>
        <Match match={rule.match} />
        {facts && <span className={route.note}>{facts}</span>}
        {wrong && (
          <span className={route.note} data-warn={writes.offline ? undefined : ""}>
            {writes.offline ? `Last known: ${lower(wrong)}` : wrong}
          </span>
        )}
      </span>
      <Uses {...p} uses={rule.use} />
      {items.length > 0 ? <ActionMenu data-command="routing.manage" label={`Actions for the rule for ${matchWords(rule.match)}`} items={items} /> : <span className={route.noMenu} aria-hidden="true" />}
    </li>
  );
}

const Group = ({ label, children }: { label: string; children: ReactNode }) => (
  <section className={own.group} aria-label={label}>
    <h3 className={own.groupHead}>{label}</h3>
    {children}
  </section>
);

// ---- the list ----------------------------------------------------------------

const isRest = (m: RuleMatch) => conditions(m).length === 0;
/** A bot's own choice, as its rule or, where it has none, its record has it. */
const choiceOf = (rules: readonly Rule[], b: { name: string; agent: string }): readonly RuleUse[] => ownRule(rules, b.name)?.use ?? [{ harness: b.agent || NO_RULE.harness }];

function ListPage(p: Shared & { all: boolean; onAll: () => void }) {
  const { rules, error, data, listed, complete, writes, go, all, onAll } = p;
  const tasks = (rules ?? []).filter((r) => !forBots(r.match));
  const known = new Set([...data.bots, ...data.archived].map((b) => b.name));
  // A bot's own rule is its line; the rest that is for bots stands before them, as it is.
  const special = (rules ?? []).filter((r) => forBots(r.match) && !(r.match.bot && known.has(r.match.bot) && ownRule(rules!, r.match.bot)?.id === r.id));
  const shown = all || data.bots.length <= SOME + 1 ? data.bots : data.bots.slice(0, SOME);
  return (
    <PageShell
      title="Routing"
      sub={ABOUT}
      actions={
        !writes.gone.has("add") &&
        rules && (
          <Button data-command="routing.view" data-control="rule-add" disabled={writes.offline} onClick={() => go({ k: "add" })}>
            + Add rule
          </Button>
        )
      }
      foot={NEXT}
      quiet
    >
      <Off writes={writes} since={p.since} rights={["add", "remove"]} />
      {error && <Alert>{`The rules could not be read: ${error}`}</Alert>}
      {!rules && !error && (data.connected ? <Waiting testId="routing">Loading…</Waiting> : <p className={styles.hint}>Nothing to show.</p>)}
      {rules && (
        <>
          <Group label="Tasks">
            <ul className={own.card} aria-label="Rules for tasks" data-testid="routing-tasks">
              {tasks.map((r) => (
                <RuleLine key={r.id} {...p} rule={r} />
              ))}
              {!tasks.some((r) => isRest(r.match)) && (
                <li className={route.line} data-rule="none">
                  <Match match={{}} />
                  <Uses {...p} uses={[NO_RULE]} last="what its bot runs on" />
                  {writes.gone.has("add") ? (
                    <span className={route.noMenu} aria-hidden="true" />
                  ) : (
                    <ActionMenu data-command="routing.manage" label="Actions for everything else" items={[{ label: "Change…", disabled: !writes.can("add"), onSelect: () => go({ k: "add", rest: true }) }]} />
                  )}
                </li>
              )}
            </ul>
            {tasks.length > 1 && <p className={styles.hint}>The first line that fits a task decides.</p>}
          </Group>
          {(data.bots.length > 0 || special.length > 0) && (
            <Group label="Bots">
              {special.length > 0 && (
                <ul className={own.card} aria-label="Rules for bots" data-testid="routing-special">
                  {special.map((r) => (
                    <RuleLine key={r.id} {...p} rule={r} note={aside(r, rules, data)} />
                  ))}
                </ul>
              )}
              {data.bots.length > 0 && (
                <ul className={`${own.card} ${route.card}`} aria-label="Bots" data-testid="routing-bots">
                  {shown.map((b) => {
                    const uses = choiceOf(rules, b);
                    const wrong = unready(uses, listed.filter((r) => onNodes(nodesOf(b), r.node)), complete, "Its node lacks");
                    return (
                      <li key={b.name} data-bot={b.name}>
                        <button type="button" data-command="routing.view" data-control="routing-bot" data-line="" className={`${bot.link} ${route.bot}`} onClick={() => go({ k: "bot", name: b.name })}>
                          <span className={route.who}>
                            <span className={route.botName} title={b.name}>
                              {b.name}
                            </span>{" "}
                            {wrong && (
                              <span className={route.note} data-warn={writes.offline ? undefined : ""}>
                                {writes.offline ? `Last known: ${lower(wrong)}` : wrong}
                              </span>
                            )}
                          </span>
                          <span className={bot.linkValue}>
                            <Uses {...p} uses={uses} />
                            <Chevron />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                  {shown.length < data.bots.length && (
                    <li>
                      <button type="button" data-command="routing.view" data-control="routing-all" data-line="" className={bot.link} onClick={onAll}>
                        <span className={bot.linkLabel}>{`Show all ${data.bots.length} bots`}</span>
                        <span className={bot.linkValue}>
                          <Chevron />
                        </span>
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </Group>
          )}
          <div className={own.card}>
            <button type="button" data-command="routing.view" data-control="routing-check" data-line="" className={bot.link} onClick={() => go({ k: "check" })}>
              <span className={bot.linkLabel}>Check a task</span>
              <span className={bot.linkValue}>
                <span className={bot.linkText} data-empty="">
                  What it runs on, and why
                </span>
                <Chevron />
              </span>
            </button>
          </div>
        </>
      )}
    </PageShell>
  );
}

const onNodes = (nodes: readonly string[], node: string) => nodes.length === 0 || node === "" || nodes.includes(node);

/** Whom a rule for every bot passes by: their own choice stands before it. */
function aside(rule: Rule, rules: readonly Rule[], data: BotsData): string | null {
  if (rule.match.bot) return data.bots.some((b) => b.name === rule.match.bot) || data.archived.some((b) => b.name === rule.match.bot) ? null : "No such bot";
  if (rule.match.repo || !rule.match.channel) return null;
  const at = rules.indexOf(rule);
  const before = data.bots.filter((b) => {
    const mine = ownRule(rules, b.name);
    return mine && rules.indexOf(mine) < at;
  });
  if (before.length === 0) return null;
  return before.length === data.bots.length ? "Not used now: every bot's own choice comes first" : `Not for ${before.length > 3 ? `${before.length} bots` : before.map((b) => b.name).join(", ")}: their own choice comes first`;
}

// ---- removing one --------------------------------------------------------------

const workersOf = (data: BotsData): Worker[] => data.bots.map((b) => ({ name: b.name, nodes: nodesOf(b) }));
const bare = (owner: string) => owner.replace(/^bot:/, "");

function RemoveDialog({ rule, then, shown, onClose, writes, words, data, listed, complete }: Shared & { rule: Rule; /** The rules when it was asked for. */ then: readonly Rule[]; shown: boolean; onClose: () => void }) {
  const toast = useToast();
  // Once it is gone the words stay as they were asked.
  const says = removeRuleAsk(rule, then, words);
  const next = afterRemoval(rule, then);
  const who = rule.match.bot ?? (rule.match.owner ? bare(rule.match.owner) : null);
  const warn = next && complete ? uncoveredText(uncovered(next, workersOf(data).filter((w) => !who || w.name === who), listed), forBots(rule.match)) : [];
  return (
    <AlertDialog
      data-command="routing.manage"
      open={shown}
      onOpenChange={(o) => !o && onClose()}
      title={says.title}
      description={writes.offline ? "The server is offline. Nothing is sent, now or later." : says.description}
      confirmLabel={says.confirm}
      confirmDisabled={!writes.can("remove")}
      onConfirm={async () => {
        await writes.send({ type: "removeRule", id: rule.id });
        toast.success("The rule is removed", undefined, ABOUT_RULES);
      }}
    >
      {!writes.offline && warn.map((w) => <Alert key={w}>{w}</Alert>)}
    </AlertDialog>
  );
}

// ---- adding one, or another in its place -----------------------------------------

type Kind = "label" | "repo" | "owner" | "goal" | "workload" | "rest";
const KINDS: readonly [Kind, string][] = [
  ["label", "Tasks with a label"],
  ["repo", "Tasks on a repo"],
  ["owner", "Tasks of a bot"],
  ["goal", "Tasks of a goal"],
  ["workload", "A kind of work"],
  ["rest", "Everything else"],
];
const kindOf = (m: RuleMatch): Kind => (conditions(m)[0]?.key as Kind | undefined) ?? "rest";
/** A label or a repo as the server takes it. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

const arrows = { up: "M4 10l4-4 4 4", down: "M4 6l4 4 4-4", out: "M4.5 4.5l7 7M11.5 4.5l-7 7" } as const;
const Arrow = ({ d }: { d: string }) => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d={d} />
  </svg>
);

function AddPage(p: Shared & { from: number | undefined; rest: boolean }) {
  const { rules, data, rows, listed, complete, runtimes, writes, go, words, from } = p;
  const toast = useToast();
  // What it takes the place of, as it was when this page opened.
  const [old] = useState(() => rules?.find((r) => r.id === from));
  const [kind, setKind] = useState<Kind>(old ? kindOf(old.match) : p.rest ? "rest" : "label");
  const [value, setValue] = useState(old && !isRest(old.match) ? (Object.values(old.match).find(Boolean) as string) : "");
  const [uses, setUses] = useState<string[]>(old ? old.use.map((u) => u.harness) : []);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const tasks = useView(kind === "label" || kind === "repo" ? { kind: "tasks.list", state: "active" } : null);
  const goals = useView(kind === "goal" ? { kind: "goals.list" } : null);
  const back = () => go(LIST);
  const typed = value.trim();
  const match: RuleMatch = kind === "rest" ? {} : typed ? { [kind]: typed } : {};
  const named = kind === "rest" || (typed !== "" && ((kind !== "label" && kind !== "repo") || NAME.test(typed)));
  // The one for the same work: this one takes its place, or it stands unused behind it.
  const same = named ? rules?.find((r) => !forBots(r.match) && sameMatch(r.match, match)) : undefined;
  const replaces = old ?? (same && editable(same, listed) ? same : undefined);
  const priority = (replaces ?? same)?.priority ?? 0;
  const before = named && rules ? overtakes(match, priority, rules, replaces?.id) : [];
  const gone = from !== undefined && rules !== undefined && !rules.some((r) => r.id === from) && !busy;

  const who = workersOf(data).filter((w) => kind !== "owner" || w.name === bare(typed));
  // For one bot's tasks the server takes only what its nodes have.
  const options = runtimeOptions(kind === "owner" && who.length === 1 ? rows.filter((r) => onNodes(who[0]!.nodes, r.node.name)) : rows, runtimes);
  const left = options.filter((o) => !uses.includes(o.name));
  const picked = uses.map((n) => options.find((o) => o.name === n) ?? { name: n, title: display(n), facts: !complete ? "" : kind === "owner" ? "Not on a node of this bot" : "No node has it" });
  const move = (i: number, to: number) => setUses((u) => u.map((x, n) => (n === i ? u[to]! : n === to ? u[i]! : x)));
  const list: RuleUse[] = uses.map((harness) => ({ harness }));
  const lacks = complete && uses.some((n) => !options.some((o) => o.name === n));
  const warn = uses.length === 0 || !named ? [] : complete ? uncoveredText(uncovered(list, who, listed)) : ["Not every node says what runs on it, so whether this leaves work without a runtime is not known."];
  const changed = !old || old.use.length !== uses.length || old.use.some((u, i) => u.harness !== uses[i]);
  const about = kind === "label" || kind === "repo" ? tasks?.tasks.filter((t) => (kind === "label" ? t.labels : (t.repos ?? [])).includes(typed)).length : undefined;

  const submit = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await writes.send({ type: "addRule", rule: { match, use: list, ...(priority ? { priority } : {}) } });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }
    // The new one goes first already: work is never without a rule.
    try {
      if (replaces) await writes.send({ type: "removeRule", id: replaces.id });
      toast.success(replaces ? "The rule is changed" : "The rule is added", undefined, ABOUT_RULES);
    } catch (e) {
      if (e instanceof Refusal && e.status === 404) toast.success("The rule is changed", undefined, ABOUT_RULES);
      else toast.error("The new rule is in, the old one stays behind it", `It is not used any more, and could not be removed: ${e instanceof Error ? e.message : String(e)}`, ABOUT_RULES);
    }
    setBusy(false);
    back();
  };
  const title = old ? "Change rule" : p.rest ? "Everything else" : "Add rule";
  const off = !writes.can("add") || busy;
  const touched = old ? changed : uses.length > 0 || typed !== "";
  return (
    <PageShell
      back={
        <Back to={back} leaves={touched}>
          Routing
        </Back>
      }
      title={title}
      sub={old ? matchWords(old.match) : "What does this work, and what takes over"}
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>New work follows it. What runs now goes on, and a started task keeps its runtime.</span>
          {!writes.gone.has("add") && (
            <Button data-command="routing.manage" data-control="rule-save" variant="primary" disabled={off || !named || uses.length === 0 || lacks || !changed || gone || !rules} busy={busy} onClick={() => void submit()}>
              {replaces ? "Change rule" : "Add rule"}
            </Button>
          )}
        </div>
      }
    >
      <Off writes={writes} since={p.since} rights={["add"]} />
      {gone && <Alert>This rule is not there any more.</Alert>}
      {problem && <Alert>{problem}</Alert>}
      {!old && (
        <div className={route.fields}>
          <Row label="For">
            <Select
              data-command="routing.manage"
              ariaLabel="What the rule is for"
              value={kind}
              disabled={off}
              options={KINDS.map(([v, label]) => ({ value: v, label }))}
              onChange={(v) => {
                setKind(v as Kind);
                setValue("");
              }}
            />
          </Row>
          {kind !== "rest" && (
            <Row label={VALUE[kind]} hint={typed && !named ? "Letters, digits, dots, dashes and underscores." : about === undefined || !named ? undefined : about === 0 ? `No open task has this ${kind} now.` : `${about} open ${about === 1 ? "task has" : "tasks have"} it now.`}>
              {kind === "label" || kind === "repo" ? (
                <Input data-command="routing.manage" className={styles.input} aria-label={VALUE[kind]} value={value} maxLength={64} spellCheck={false} autoCapitalize="off" autoComplete="off" disabled={off} onChange={(e) => setValue(e.target.value)} />
              ) : (
                <Select
                  data-command="routing.manage"
                  ariaLabel={VALUE[kind]}
                  value={value}
                  disabled={off}
                  options={[
                    ...(value ? [] : [{ value: "", label: "Choose…" }]),
                    ...(kind === "owner" ? data.bots.map((b) => ({ value: `bot:${b.name}`, label: b.name })) : kind === "goal" ? (goals?.goals ?? []).filter((g) => g.state !== "done" && g.state !== "dropped").map((g) => ({ value: g.name, label: g.name })) : WORKLOADS.map(([v, label]) => ({ value: v, label }))),
                  ]}
                  onChange={setValue}
                />
              )}
            </Row>
          )}
        </div>
      )}
      {!old && same && (
        <p className={styles.hint}>
          {replaces ? `There is a rule for this: ${words(same.use)}. This one takes its place.` : `There is a rule for this: ${words(same.use)}. This one goes first, and the other stays unused behind it.`}
        </p>
      )}
      <Group label="Runs on">
        {picked.length > 0 && (
          <ol className={`${own.card} ${route.steps}`} aria-label="Runtimes, in order">
            {picked.map((o, i) => (
              <li key={o.name} className={route.step} data-runtime={o.name}>
                <span className={route.place}>{i === 0 ? "First" : "Then"}</span>
                <span className={route.stepText}>
                  <span className={route.stepName} title={o.title}>
                    {o.title}
                  </span>
                  {o.facts && <span className={own.facts}>{o.facts}</span>}
                </span>
                <span className={route.buttons}>
                  <Button data-command="routing.manage" data-control="rule-order" variant="ghost" icon aria-label={`Move ${o.title} up`} disabled={off || i === 0} onClick={() => move(i, i - 1)}>
                    <Arrow d={arrows.up} />
                  </Button>
                  <Button data-command="routing.manage" data-control="rule-order" variant="ghost" icon aria-label={`Move ${o.title} down`} disabled={off || i === picked.length - 1} onClick={() => move(i, i + 1)}>
                    <Arrow d={arrows.down} />
                  </Button>
                  <Button data-command="routing.manage" data-control="rule-order" variant="ghost" icon aria-label={`Take ${o.title} out`} disabled={off} onClick={() => setUses((u) => u.filter((x) => x !== o.name))}>
                    <Arrow d={arrows.out} />
                  </Button>
                </span>
              </li>
            ))}
          </ol>
        )}
        {left.length > 0 ? (
          <Select
            data-command="routing.manage"
            ariaLabel={uses.length === 0 ? "Choose a runtime" : "Add a fallback"}
            value=""
            disabled={off}
            options={[{ value: "", label: uses.length === 0 ? "Choose a runtime…" : "Add a fallback…" }, ...left.map((o) => ({ value: o.name, label: [o.title, o.facts].filter(Boolean).join(" · ") }))]}
            onChange={(v) => v && setUses((u) => [...u, v])}
          />
        ) : (
          uses.length === 0 && <p className={styles.hint}>{runtimes.loading ? "Loading…" : "There is no runtime to choose from. Add one under Runtimes."}</p>
        )}
      </Group>
      {warn.map((w) => (
        <Alert key={w}>{w}</Alert>
      ))}
      {before.length > 0 && <p className={styles.hint}>{`It goes before ${before.length > 3 ? `${before.length} other rules` : before.map((r) => matchWords(r.match)).join(", ")}: work that fits both follows the newest.`}</p>}
    </PageShell>
  );
}
const VALUE = { label: "Label", repo: "Repo", owner: "Bot", goal: "Goal", workload: "Kind" } as const;

/** The runtimes there are, once each by name. One that is a different tool on each node cannot be named for all of them. */
function runtimeOptions(rows: readonly RuntimeRow[], runtimes: RuntimesData): { name: string; title: string; facts: string }[] {
  const by = new Map<string, RuntimeRow[]>();
  for (const r of rows) if (!r.r.pending && r.group !== "off") by.set(r.r.name, [...(by.get(r.r.name) ?? []), r]);
  const many = runtimes.nodes.length > 1;
  return [...by].flatMap(([name, all]) => {
    if (new Set(all.map((r) => r.r.harness)).size > 1) return [];
    const titles = new Set(all.map((r) => r.title));
    const wrong = all.some((r) => r.group === "working") ? null : (all.find((r) => r.problem)?.problem ?? "its node is offline");
    return [{ name, title: titles.size === 1 ? all[0]!.title : display(name), facts: [wrong ? sentence(wrong) : "Ready", many ? (all.length === runtimes.nodes.length ? "on every node" : `on ${all.map((r) => place(runtimes, r.node.name)).join(", ")}`) : null].filter(Boolean).join(" · ") }];
  });
}

// ---- a bot ---------------------------------------------------------------------

function BotPage(p: Shared & { name: string; part: "runtime" | "backup" | null }) {
  const { name, part, rules, data, runtimes, rows, writes, go } = p;
  const live = useView({ kind: "bot.detail", bot: name });
  const last = useLast<BotView>(`${p.profile} bot ${name}`, live?.detail ?? undefined, data.connected);
  const view = useOwn(p.profile, last.value);
  const botWrites = useBotWrites(p.profile);
  const [channel, setChannel] = useState<RuleChannel | "">("");
  const b = data.bots.find((x) => x.name === name);
  const back = () => go(part ? { k: "bot", name } : LIST);
  const up = <Back to={back}>{part ? name : "Routing"}</Back>;
  if (!b || !view)
    return (
      <PageShell back={up} title={name} sub="">
        <Off writes={writes} since={p.since} rights={[]} />
        {data.connected && (data.error ?? (live?.status === "error" && b)) ? <Alert>{`${name} could not be read: ${data.error ?? live?.error}`}</Alert> : <p className={styles.hint}>{!b && !data.loading && data.connected ? "This bot is not there any more." : data.connected ? "Loading…" : "Nothing is known of it yet."}</p>}
      </PageShell>
    );
  const mine = homeRuntimes(b, rows, runtimes);
  if (part) return <RuntimePart key={part} b={b} view={view} mine={mine} runtimes={runtimes} writes={botWrites} since={last.since} back={back} up={up} part={part} />;
  const chosen = ownRule(rules ?? [], name);
  // More than the two lines above it can say.
  const odd = chosen && (chosen.use.length > 2 || chosen.use.some((u) => u.node || u.model || u.effort)) ? [chosen] : [];
  const theirs = [...odd, ...(rules ?? []).filter((r) => r.id !== chosen?.id && (r.match.bot === name || r.match.owner === `bot:${name}`))];
  return (
    <PageShell back={up} title={name} sub="What it runs on, and why" foot={NEXT} quiet>
      <Off writes={writes} since={last.since} rights={theirs.length > 0 ? ["remove"] : []} />
      <Group label="Runs on">
        <div className={`${own.card} ${bot.rows}`}>
          <RuntimeLinks d={view.bot} mine={mine} open={(to) => go({ k: "choice", name, part: to })} />
        </div>
      </Group>
      <Explain key={channel} {...p} of={channel ? { bot: name, channel } : { bot: name }} channel={channel} onChannel={setChannel} />
      {theirs.length > 0 && (
        <Group label="Its rules">
          <ul className={own.card} aria-label={`Rules for ${name}`}>
            {theirs.map((r) => (
              <RuleLine key={r.id} {...p} rule={r} note={r.id === chosen?.id ? "Its own choice, whole" : null} />
            ))}
          </ul>
        </Group>
      )}
    </PageShell>
  );
}

// ---- a task --------------------------------------------------------------------

function CheckPage(p: Shared) {
  const { go, data } = p;
  const [q, setQ] = useState("");
  const typed = q.trim();
  const found = useView({ kind: "tasks.list", state: "active", limit: TASKS, ...(typed ? { q: typed } : {}) });
  const last = useLast(`${p.profile} check ${typed}`, found?.status === "ready" ? found.tasks : undefined, data.connected);
  const number = /^#?(\d{1,9})$/.exec(typed);
  const asked = number ? Number(number[1]) : 0;
  const tasks = last.value ?? [];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const task = asked || (tasks.length === 1 ? tasks[0]!.id : 0);
    if (task) go({ k: "check", task });
  };
  return (
    <PageShell back={<Back to={() => go(LIST)}>Routing</Back>} title="Check a task" sub="What it runs on, and why">
      <Off writes={p.writes} since={p.since} rights={[]} />
      <form data-command="routing.view" onSubmit={submit}>
        <Input data-command="routing.view" data-control="routing-task" className={route.find} aria-label="Task number or title" placeholder="Task number or title" value={q} maxLength={200} spellCheck={false} autoComplete="off" onChange={(e) => setQ(e.target.value)} />
      </form>
      {(tasks.length > 0 || asked > 0) && (
        <ul className={`${own.card} ${route.card}`} aria-label="Open tasks">
          {asked > 0 && !tasks.some((t) => t.id === asked) && <TaskLine id={asked} title="Not among the open ones" onOpen={() => go({ k: "check", task: asked })} />}
          {tasks.map((t) => (
            <TaskLine key={t.id} id={t.id} title={t.title} onOpen={() => go({ k: "check", task: t.id })} />
          ))}
        </ul>
      )}
      {tasks.length === 0 && !asked && <p className={styles.hint}>{!last.value && data.connected ? "Loading…" : typed ? "No open task has that." : "No open task."}</p>}
      {found && found.total > tasks.length && <p className={styles.hint}>{`${found.total - tasks.length} more. Type to find one.`}</p>}
    </PageShell>
  );
}

function TaskLine({ id, title, onOpen }: { id: number; title: string; onOpen: () => void }) {
  return (
    <li data-task={id}>
      <button type="button" data-command="routing.view" data-control="routing-task" data-line="" className={bot.link} onClick={onOpen}>
        <span className={bot.linkLabel}>{`#${id}`}</span>
        <span className={`${bot.linkText} ${bot.grow}`} title={title}>
          {title}
        </span>
        <Chevron />
      </button>
    </li>
  );
}

function TaskPage(p: Shared & { task: number }) {
  const { task, go, data } = p;
  const live = useView({ kind: "task.detail", taskId: task });
  const last = useLast(`${p.profile} task ${task}`, live?.task ?? undefined, data.connected);
  return (
    <PageShell back={<Back to={() => go({ k: "check" })}>Check a task</Back>} title={`Task #${task}`} sub={last.value?.title ?? ""} foot={NEXT} quiet>
      <Off writes={p.writes} since={p.since} rights={[]} />
      <Explain {...p} of={{ task }} />
    </PageShell>
  );
}

// ---- why, as the server says ----------------------------------------------------

type Said = { placement: PlacementView | null; why: Explained | null };

/** What `of` runs on next, in the order the server tries it, and which rule says so. Read again when something it shows changes. */
function Explain({ profile, of, rows, runtimes, data, channel, onChannel }: Pick<Shared, "profile" | "rows" | "runtimes" | "data"> & { of: PlacementOf; channel?: RuleChannel | ""; onChannel?: (c: RuleChannel | "") => void }) {
  const api = useAxe();
  const key = JSON.stringify(of);
  const [said, setSaid] = useState<Said>();
  const [error, setError] = useState<string | null>(null);
  // The reads asked and the newest one shown: a late answer never replaces a newer one.
  const asked = useRef(0);
  const landed = useRef(0);
  const read = useCallback(() => {
    const n = ++asked.current;
    void api.getPlacement(JSON.parse(key) as PlacementOf).then((r) => {
      if (n < landed.current) return;
      landed.current = n;
      if (r.ok) {
        setSaid({ placement: placementFrom(r.value), why: explainFrom(r.value) });
        setError(null);
      } else setError(r.error);
    });
  }, [api, key]);
  useTopicRead(read, ["runtimes", "node", "bots", "bot", "tasks"], data.connected);
  const { value } = useLast<Said>(`${profile} why ${key}`, said, data.connected);
  const many = runtimes.nodes.length > 1;
  const s = value?.placement;
  const task = "task" in of;
  // Also with one channel chosen, which has no rules left out to name.
  const channels = onChannel && (channel !== "" || value?.why?.channels);
  return (
    <section className={own.group} aria-label="What it tries, in order" data-testid="routing-explain">
      <div className={route.explain}>
        <h3 className={own.groupHead}>What it tries, in order</h3>
        {channels && (
          <div className={styles.segmented} role="group" aria-label="For its runs on">
            {([["", "Any"], ...CHANNELS] as const).map(([v, label]) => (
              <button key={v} type="button" data-command="routing.view" data-control="routing-channel" className={`${styles.segment} ${route.segment}`} aria-pressed={v === channel} data-checked={v === channel || undefined} onClick={() => onChannel(v)}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && data.connected && <Alert>{`The server did not say: ${error}`}</Alert>}
      {!value && !error && <p className={styles.hint}>{data.connected ? "Loading…" : "Nothing is known of it yet."}</p>}
      {value && !s && !error && <p className={styles.hint}>This server does not say.</p>}
      {value?.why && <p className={route.why}>{because(value.why)}</p>}
      {s && s.tuples.length > 0 && (
        <ol className={own.card} aria-label="Runtimes it tries">
          {s.tuples.map((t) => (
            <Try key={t.tuple + t.entry} t={t} rows={rows} place={many ? place(runtimes, nodeIdOf(t.node) ?? t.node) : null} old={!data.connected} />
          ))}
        </ol>
      )}
      {s && !s.chosen && <p className={route.why}>{value?.why?.barred ? `No node may take ${task ? "it: its owner allows none" : "its runs: it is allowed on none"}.` : unplacedText(s, task, (n) => place(runtimes, n))}</p>}
      {channels && channel === "" && <p className={styles.hint}>Its runs on some channels have a rule of their own. Choose one to see it.</p>}
    </section>
  );
}

const STATUS = { live: "Ready", offline: "Its node is offline", full: "Its node is busy", out: "Cannot work now", filtered: "Left out" } as const;

function Try({ t, rows, place: on, old }: { t: TupleItem; rows: readonly RuntimeRow[]; place: string | null; old: boolean }) {
  const row = rows.find((r) => r.node.name === nodeIdOf(t.node) && r.r.name === t.runtime);
  const how = t.entry.split("/").pop()!.split(":").slice(1);
  const state = t.draining && t.status !== "filtered" ? "Its node is draining" : t.why ? sentence(t.why) : STATUS[t.status];
  const title = row?.title ?? display(t.runtime ?? t.entry.split("/").pop()!.split(":")[0]!);
  return (
    <li className={route.step} data-tuple={t.tuple} data-chosen={t.chosen || undefined}>
      <span className={own.dot} data-tone={old || t.status === "offline" || t.status === "filtered" ? "idle" : t.status === "live" && !t.draining ? "ok" : "warn"} aria-hidden="true" />
      <span className={route.stepText}>
        <span className={route.stepName} title={title}>
          {[title, ...(how[0] ? [how[0]] : []), ...(how[1] ? [`${how[1]} effort`] : [])].join(", ")}
        </span>
        <span className={own.facts} title={state}>
          {[on ? `on ${on}` : null, state, t.session ? "has its session" : null].filter(Boolean).join(" · ")}
        </span>
      </span>
      {t.chosen && <span className={route.now}>{old ? "Was next" : "Next"}</span>}
    </li>
  );
}

/** What becomes of work nothing can take now. */
function unplacedText(s: PlacementView, task: boolean, node: (id: string) => string): string {
  const at = s.unplaced?.node ? node(nodeIdOf(s.unplaced.node) ?? s.unplaced.node) : null;
  if (s.unplaced?.then === "escalate") return `${at ?? "Its node"} has none of these, so ${task ? "the task" : "it"} stops and comes to you.`;
  if (s.unplaced?.then === "resume") return `None of these is ready. It goes on where it was${at ? `, on ${at}` : ""}.`;
  return "None of these can take it now, so it waits until one can.";
}
