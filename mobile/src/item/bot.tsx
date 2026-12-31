/**
 * A bot's page: what it does now, what it runs on, its work and who it is.
 * Each line opens its list, or what can be changed about it. The words and
 * rules are Desktop's Settings → Bots (`bot-manage.ts`); what is changed only
 * on a computer is shown here and says so.
 */
import type { BotSummary } from "@axe-os/api-types";
import { botNameProblem } from "@axe-os/api-types";
import { ago, serviceDetail, serviceTime, serviceTone, stateWord } from "@axe-os/client-core";
import { BACKUP_NOTE, botIcons, botMenu, firstLine, goalStateWord, nextAt, nextWake, RUNTIME_BUSY, runsOnWords, runtimeChoices, runtimeEdit, runtimeSaid, stuckNote, telegramWords, workFacts, workViews, type BotRight } from "@axe-os/client-core/bot-manage";
import { botNow, RUNTIME_CHANGE_NOTE } from "@axe-os/client-core/bots";
import { botCost, usd } from "@axe-os/client-core/cost";
import { homeRuntimes, nodesOf, place, runtimeNamed, when } from "@axe-os/client-core/runtime-rows";
import { useContext, useMemo, useState, type ReactElement } from "react";
import { AccessibilityInfo, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { askArchive, askPause, askStop, renameBot, resumeBot, useBots, useBotView, useLiveRuns, useRights, useRuntimes, type OwnView } from "../bots";
import { useNow, useSession, useView } from "../hooks";
import { Follow } from "../links";
import { session } from "../session";
import { GUTTER } from "../theme";
import { Tile } from "../threads";
import { Field } from "../ui/field";
import { Markdown } from "../ui/markdown";
import { useScale } from "../ui/glyphs";
import { Action, Soft } from "../ui/parts";
import { T } from "../ui/text";
import { Choice, dotOf, Entry, Line, Section } from "./bot-parts";
import { RunRow, runTitle } from "./run-row";
import { Foot, Loading, missingOf, Problem, Rows, Top, useSheet, type Row } from "./sheet";

/** What of a bot has a page of its own. */
export type BotPart = "runtime" | "backup" | "name" | "runs" | "goals" | "services" | "routines" | "wake" | "cost" | "identity" | "conduct";
export const PART = "part:";
const TITLES: Record<BotPart, string> = { runtime: "Runtime", backup: "Backup", name: "Rename", runs: "Runs", goals: "Goals", services: "Services", routines: "Routines", wake: "Next wake", cost: "Cost", identity: "Identity", conduct: "Conduct" };

const Hint = ({ children }: { children: string }) => (
  <T size="sub" color="textTertiary">
    {children}
  </T>
);
/** Why something on the page is off. */
const Why = ({ rights }: { rights: readonly BotRight[] }) => {
  const why = useRights().why(rights);
  // Offline the header says so already.
  const { status } = useSession().conn;
  return why && status !== "offline" ? (
    <T size="sub" color="textSecondary" accessibilityLiveRegion="polite" style={s.why}>
      {why}
    </T>
  ) : null;
};

function Overview({ b, view, open }: { b: BotSummary; view: OwnView; open: (part: BotPart) => void }) {
  const { close } = useSheet();
  const go = useContext(Follow);
  const rights = useRights();
  const { bottom } = useSafeAreaInsets();
  const { principal } = useSession().conn;
  const at = useNow();
  const large = useScale() > 1.3;
  const bots = useBots();
  const runtimes = useRuntimes(bots);
  const live = useLiveRuns(b.name);
  const now = botNow(b, live, when, at);
  const v = workViews(b.name);
  const facts = workFacts(b.name, { goals: useView(v.goals), services: useView(v.services), routines: useView(v.routines), cost: useView(v.cost) });
  const last = useView({ kind: "runs.list", source: "bot", bot: b.name, limit: 1 });
  const mine = homeRuntimes(b, runtimes.rows, runtimes);
  const d = view.bot;
  const runsOn = (name: string) => {
    const row = runtimeNamed(mine, name);
    const { title, wrong } = runsOnWords(row, name);
    return { value: wrong ? `${title} · ${wrong}` : title, dot: dotOf(row) };
  };
  const nodes = nodesOf(b);
  const home = runtimes.nodes.find((n) => n.name === nodes[0]);
  const wake = nextWake(b, at);
  const own = live.filter((r) => r.kind !== "task").length;
  const newest = last?.runs[0];
  const runs = own ? `${own} live` : newest ? `last ${ago(newest.started_at, at)}`.replace("last now", "just now") : last?.status === "ready" ? "None yet" : "–";
  const telegram = view.channels.find((c) => c.kind === "telegram");
  const paused = b.state === "paused";
  const has = (r: BotRight) => !rights.gone.has(r);
  const first = paused ? has("resumeBot") : has("pauseBot");
  const stop = has("stopBot") && b.live_run !== null;
  const menu = botMenu(b, "page", rights)
    .filter((i) => i.id === "rename" || i.id === "archive")
    .map((i) => ({ label: i.label, icon: i.icon, danger: i.danger, disabled: i.disabled, onPress: () => (i.id === "rename" ? open("name") : askArchive(b.name, close)) }));
  return (
    <>
      <Top icon={<Tile name={b.name} working={now.state === "working"} />} title={b.name} subtitle={[now.text, now.since].filter(Boolean).join(" · ")} menu={menu} />
      <ScrollView testID="bot-page" style={s.fill} nestedScrollEnabled contentContainerStyle={{ paddingHorizontal: GUTTER, paddingTop: 8, paddingBottom: Math.max(bottom, 16) + 16 }}>
        <Why rights={["pauseBot", "resumeBot", "stopBot", "renameBot", "archiveBot"]} />
        {!b.archived && (first || stop) && (
          <View style={[s.acts, large && s.stacked]}>
            {first && (
              <View style={!large && s.fill}>
                {paused ? (
                  <Soft testID="bot-resume" icon={botIcons.resume} label="Resume" disabled={!rights.can("resumeBot") || rights.busy(`resume ${b.name}`)} onPress={() => resumeBot(b.name)} />
                ) : (
                  <Soft testID="bot-pause" icon={botIcons.pause} label="Pause" disabled={!rights.can("pauseBot") || rights.busy(`pause ${b.name}`)} onPress={() => askPause(b.name)} />
                )}
              </View>
            )}
            {stop && (
              <View style={!large && s.fill}>
                <Soft testID="bot-stop" icon={botIcons.stop} label="Stop run" disabled={!rights.can("stopBot") || rights.busy(`stop ${b.name}`)} onPress={() => askStop(b.name)} />
              </View>
            )}
          </View>
        )}
        <Section title="Runs on">
          <Line testID="line-runtime" label="Runtime" {...runsOn(d.agent)} onPress={() => open("runtime")} />
          <Line testID="line-backup" label="Backup" {...(d.backup ? runsOn(d.backup) : { value: "None" })} last={!nodes.length} onPress={() => open("backup")} />
          {nodes.length > 0 && <Line testID="line-node" label={nodes.length > 1 ? "Nodes" : "Node"} value={`${nodes.map((n) => place(runtimes, n)).join(", ")}${home && !home.online ? " · offline" : ""}`} last onPress={() => go("axe.fleet")} />}
        </Section>
        <Section title="Its work">
          <Line testID="line-runs" label="Runs" value={runs} onPress={() => open("runs")} />
          <Line testID="line-goals" label="Goals" value={facts.goals ?? "–"} onPress={() => open("goals")} />
          <Line testID="line-services" label="Services" value={facts.services ?? "–"} onPress={() => open("services")} />
          <Line testID="line-routines" label="Routines" value={facts.routines ?? "–"} onPress={() => open("routines")} />
          <Line testID="line-wake" label="Next wake" value={wake?.text ?? "None"} onPress={wake ? () => open("wake") : undefined} />
          <Line testID="line-cost" label="Cost" value={facts.cost ? `${facts.cost} this week` : "–"} last onPress={() => open("cost")} />
        </Section>
        <Section title="About">
          <Line testID="line-name" label="Name" value={b.name} onPress={has("renameBot") && !b.archived ? () => open("name") : undefined} />
          <Line testID="line-identity" label="Identity" value={firstLine(d.identity) || "Not written yet"} onPress={d.identity.trim() ? () => open("identity") : undefined} />
          <Line testID="line-conduct" label="Conduct" value={firstLine(d.conduct) || "Not written yet"} onPress={d.conduct.trim() ? () => open("conduct") : undefined} />
          <Line testID="line-telegram" label="Telegram" value={[telegramWords(view.channels), telegram?.username && `@${telegram.username}`].filter(Boolean).join(" · ")} last />
        </Section>
        <View style={s.foot}>
          <Hint>Identity, conduct, nodes and Telegram are changed in Axe on a computer.</Hint>
        </View>
      </ScrollView>
    </>
  );
}

function RuntimePage({ b, view, part }: { b: BotSummary; view: OwnView; part: "runtime" | "backup" }) {
  const { back } = useSheet();
  const rights = useRights();
  const runtimes = useRuntimes(useBots());
  const mine = homeRuntimes(b, runtimes.rows, runtimes);
  const { now, choices, held, none, stuck, title } = runtimeChoices(part, view.bot, view.served, mine);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const value = picked ?? now;
  // The server changes no runtime under a run.
  const working = part === "runtime" && b.live_run !== null;
  const off = !rights.can("runtime") || busy;
  const save = async () => {
    setBusy(true);
    setProblem("");
    try {
      await session.change({ type: "editBot", bot: b.name, edit: runtimeEdit(part, value) });
      AccessibilityInfo.announceForAccessibility(runtimeSaid(part, b.name, value, title(value)));
      back?.();
    } catch (e) {
      setProblem((e as Error).message);
      setBusy(false);
    }
  };
  const home = nodesOf(b)[0];
  const rows: Row[] = choices.map((c) => ({ key: c.value || "none", el: () => <Choice testID={`pick-${c.value || "none"}`} title={c.title} facts={c.facts} dot={c.row && dotOf(c.row)} picked={value === c.value} off={c.off || off} onPick={() => setPicked(c.value)} /> }));
  return (
    <>
      <Top title={TITLES[part]} subtitle={part === "runtime" ? `What ${b.name} thinks with${home ? `, on ${place(runtimes, home)}` : ""}` : `Used while ${b.name}'s runtime cannot work`} />
      <Rows
        rows={rows}
        extraData={[value, off]}
        accessibilityRole="radiogroup"
        ListHeaderComponent={
          <View style={s.notes}>
            <Why rights={["runtime"]} />
            {working && <Hint>{RUNTIME_BUSY(b.name)}</Hint>}
            {stuck.length > 0 && <Hint>{stuckNote(b.name, stuck).replace("under Routing", "under Routing in Axe on a computer")}</Hint>}
            {none && (runtimes.loading ? <Loading label="Loading runtimes…" bare /> : <Hint>Its node has no runtime to choose from.</Hint>)}
          </View>
        }
      />
      <Foot>
        {!!problem && (
          <T size="sub" color="statusDanger" accessibilityRole="alert">
            {problem}
          </T>
        )}
        <Hint>{part === "runtime" ? RUNTIME_CHANGE_NOTE : BACKUP_NOTE}</Hint>
        {!rights.gone.has("runtime") && <Action testID="save-runtime" label={busy ? "Changing…" : part === "runtime" ? "Change runtime" : "Change backup"} disabled={off || working || value === now || held(value)} onPress={() => void save()} />}
      </Foot>
    </>
  );
}

function RenamePage({ b, onRenamed }: { b: BotSummary; onRenamed: (to: string) => void }) {
  const rights = useRights();
  const [name, setName] = useState(b.name);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const typed = name.trim();
  const wrong = typed && typed !== b.name ? botNameProblem(typed) : null;
  const ready = !!typed && typed !== b.name && !wrong && !busy && rights.can("renameBot");
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    const text = await renameBot(b.name, typed);
    setBusy(false);
    if (text) setRefused({ name: typed, text });
    else onRenamed(typed);
  };
  return (
    <>
      <Top title={`Rename ${b.name}`} subtitle="Its chats and work stay as they are" />
      <ScrollView style={s.fill} keyboardShouldPersistTaps="handled" contentContainerStyle={s.form}>
        <Why rights={["renameBot"]} />
        <Field testID="rename-input" label="Name" value={name} onChangeText={setName} autoFocus selectTextOnFocus autoComplete="off" returnKeyType="done" onSubmitEditing={() => void save()} problem={wrong ?? (refused?.name === typed ? refused.text : null)} />
        <Action testID="rename-save" label={busy ? "Renaming…" : "Rename"} disabled={!ready} onPress={() => void save()} />
      </ScrollView>
    </>
  );
}

function List({ title, sub, view, rows, none, scope, about }: { title: string; sub: string; view: { status: "idle" | "loading" | "ready" | "error"; error: string | null } | null; rows: Row[]; none: string; scope: Parameters<typeof missingOf>[4]; about?: string }) {
  const missing = missingOf(view, view?.status === "ready" || rows.length > 0, "Loading…", `Couldn't load the ${title.toLowerCase()}`, scope);
  return (
    <>
      <Top title={title} subtitle={sub} />
      {missing ?? <Rows testID="bot-list" rows={rows} ListEmptyComponent={<T color="textSecondary">{none}</T>} ListFooterComponent={about ? <Hint>{about}</Hint> : undefined} />}
    </>
  );
}

function RunsPage({ bot }: { bot: string }) {
  const me = useSession().conn.principal;
  const now = useNow();
  const view = useView({ kind: "runs.list", source: "bot", bot, limit: 100 });
  const chats = useView({ kind: "chats.summary" })?.chats ?? [];
  return <List title="Runs" sub={bot} view={view} scope="runs" none="No runs yet." rows={(view?.runs ?? []).map((r) => ({ key: String(r.id), el: () => <RunRow run={r} title={runTitle(r, chats, me)} now={now} /> }))} />;
}

function GoalsPage({ bot }: { bot: string }) {
  const view = useView(workViews(bot).goals);
  return <List title="Goals" sub={bot} view={view} scope="goals" none="It has no goals." rows={(view?.goals ?? []).map((g) => ({ key: g.name, el: () => <Entry title={g.name} dot={g.state === "active" ? "accentTeal" : "textTertiary"} detail={[goalStateWord(g), firstLine(g.intent)].filter(Boolean).join(" · ")} /> }))} />;
}

function ServicesPage({ bot }: { bot: string }) {
  const now = useNow();
  const view = useView(workViews(bot).services);
  const dots = { ok: "accentTeal", failed: "statusDanger", warn: "accentAmber" } as const;
  return <List title="Services" sub={bot} view={view} scope="services" none="It runs no services." rows={(view?.services ?? []).map((x) => ({ key: x.name, el: () => <Entry title={x.name} dot={dots[serviceTone(x) as keyof typeof dots] ?? "textTertiary"} detail={[stateWord(x), serviceTime(x, now), serviceDetail(x)].filter(Boolean).join(" · ")} /> }))} />;
}

function RoutinesPage({ bot }: { bot: string }) {
  const go = useContext(Follow);
  const view = useView(workViews(bot).routines);
  const rows = (view?.routines ?? [])
    .filter((r) => !r.archived)
    .map((r) => ({
      key: String(r.id),
      el: () => <Entry testID={`routine-${r.id}`} title={r.name || r.title} dot={r.enabled ? "accentTeal" : "textTertiary"} detail={[r.enabled ? (r.next_at > 0 ? nextAt(r.next_at) : "On") : "Off", r.name ? r.title : ""].filter(Boolean).join(" · ")} onPress={r.latest_task ? () => go(`task:${r.latest_task}`) : undefined} />,
    }));
  return <List title="Routines" sub={bot} view={view} scope="routines" none="It has no routines." rows={rows} about={rows.length ? "A tap opens the task a routine made last." : undefined} />;
}

const SPANS = [
  ["24h", "Last 24 hours"],
  ["7d", "Last 7 days"],
  ["30d", "Last 30 days"],
] as const;
function CostPage({ bot }: { bot: string }) {
  const got = [useView({ kind: "stats.cost", since: "24h", breakdown: "bot" }), useView(workViews(bot).cost), useView({ kind: "stats.cost", since: "30d", breakdown: "bot" })];
  const failed = got.find((g) => g?.status === "error" && !g.data);
  return (
    <>
      <Top title="Cost" subtitle={bot} />
      {failed ? (
        <Problem text={`Couldn't load the cost: ${failed.error ?? "No answer"}`} onRetry={() => session.hub.touch("stats", { force: true })} />
      ) : (
        <View style={s.body}>
          {SPANS.map(([since, label], i) => {
            const cost = botCost(got[i]?.data ?? null, bot);
            return <Line key={since} testID={`cost-${since}`} label={label} value={cost === null ? "–" : usd(cost)} last={i === SPANS.length - 1} />;
          })}
          <Hint>What its runs and its tasks used, as its runtimes report it.</Hint>
        </View>
      )}
    </>
  );
}

function WakePage({ b }: { b: BotSummary }) {
  const wake = nextWake(b, useNow());
  return (
    <>
      <Top title="Next wake" subtitle={b.name} />
      <View style={s.body}>
        <T>{wake?.more ?? "Nothing is due. A message wakes it at once."}</T>
      </View>
    </>
  );
}

function TextPage({ title, sub, text }: { title: string; sub: string; text: string }) {
  return (
    <>
      <Top title={title} subtitle={sub} />
      <Rows rows={[{ key: "text", el: () => <Markdown text={text} /> }]} ListFooterComponent={<Hint>It is changed in Axe on a computer.</Hint>} />
    </>
  );
}

/** `part`: null for the page itself. */
export function BotView({ name, part, open, onRenamed }: { name: string; part: BotPart | null; open: (part: BotPart) => void; onRenamed: (to: string) => void }): ReactElement {
  const bots = useBots();
  const b = useMemo(() => bots?.find((x) => x.name === name), [bots, name]);
  const { view, status, error } = useBotView(name);
  if (!b || !view)
    return (
      <>
        <Top title={part ? TITLES[part] : name} subtitle={part ? name : undefined} />
        {bots && !b ? <Problem text="This bot is not there any more." /> : missingOf({ status: status as "loading", error }, false, "Loading…", `${name} could not be read`, "bots")}
      </>
    );
  switch (part) {
    case null:
      return <Overview b={b} view={view} open={open} />;
    case "runtime":
    case "backup":
      return <RuntimePage b={b} view={view} part={part} />;
    case "name":
      return <RenamePage b={b} onRenamed={onRenamed} />;
    case "runs":
      return <RunsPage bot={name} />;
    case "goals":
      return <GoalsPage bot={name} />;
    case "services":
      return <ServicesPage bot={name} />;
    case "routines":
      return <RoutinesPage bot={name} />;
    case "cost":
      return <CostPage bot={name} />;
    case "wake":
      return <WakePage b={b} />;
    case "identity":
    case "conduct":
      return <TextPage title={TITLES[part]} sub={name} text={view.bot[part]} />;
  }
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  acts: { flexDirection: "row", gap: 12, paddingTop: 8 },
  stacked: { flexDirection: "column" },
  why: { paddingVertical: 6 },
  notes: { gap: 8 },
  foot: { paddingTop: 20 },
  body: { paddingHorizontal: GUTTER, paddingTop: 8, gap: 8 },
  form: { paddingHorizontal: GUTTER, paddingTop: 12, paddingBottom: 24, gap: 22 },
});
