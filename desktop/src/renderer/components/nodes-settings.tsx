/**
 * Settings → Nodes: the computers the bots work on. This Mac comes first,
 * with the switch that turns its node on and off, then the others with their
 * state and load; a page per node, a page for each thing of it, moving its
 * bots, changing its key, and adding one.
 *
 * Changes go to the server at once and nothing is queued (`node-writes.ts`).
 * What stops work or cannot be undone is asked first and says what it stops,
 * by name; while that is not known it cannot be confirmed. A join code and a
 * new key are shown once, masked in pictures bots take, and are gone with
 * their page. This Mac's own node also works for a profile that is not in
 * use (`local-node.tsx`): the app runs it, not the server.
 */
import { nodeRuns, pctText, serviceTone, stateWord } from "@axe-os/client-core";
import { nodesEffect } from "@axe-os/client-core/bots";
import { timeLeft } from "@axe-os/client-core/channels";
import { buildVersion, keyText, release, skewed, type NodeView } from "@axe-os/client-core/fleet-nodes";
import { botsOn, changeKeyAsk, drainNodeAsk, fixRunsAsk, moveBotsAsk, openRuns, removeAsk, removeHeld, withoutHints } from "@axe-os/client-core/node-manage";
import { inUse, percent, pickBody, needsInstall, sttOf } from "@axe-os/client-core/stt";
import type { NodeDetail, NodeJoinCode, NodeKey, NodeMigration, NodeSample } from "@axe-os/api-types";
import { actionIcons, type Icon } from "@axe-os/tokens";
import { ActionMenu, Alert, AlertDialog, Button, Input, Panel, Select, useToast, type ActionItem } from "@axe-os/ui";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { NodeSummary } from "../../shared/api-types";
import type { ProfilesState, ProfileView } from "../../shared/profiles";
import { NODE_PARTS, type NodePart, type NodesPage, type SettingsPage } from "../../shared/settings-sections";
import { unwrap, useAxe } from "../api";
import { nodesOf, useBots, useView, type BotsData } from "../bots-data";
import { useHubTouch } from "../hub-client";
import { aboutNode, heldBy, mayNotNode, useNodeWrites, type NodeRight, type NodeWrites } from "../node-writes";
import { connectedSince, loadOf, osName, seenAgo, stateOf, useNode, useNodes, type NodeNow, type NodesData } from "../nodes-data";
import { rowsOf, toneOf, useRuntimes, when, type RuntimeRow } from "../runtimes-data";
import { Refusal } from "../server-writes";
import { useNodeStt } from "../stt";
import { AskList } from "./ask-list";
import { LocalNodePanel, useLocalNode, type LocalNode } from "./local-node";
import { Waiting } from "./runtime-login";
import { APPLIES, BackLabel, Chevron, count, OfflineText, PageShell, pic, usePageFocus } from "./settings-page";
import { Row } from "./settings-parts";
import { ModelList } from "./speech-models";
import ask from "./ask-list.module.css";
import bot from "./bots-settings.module.css";
import own from "./runtimes-settings.module.css";
import styles from "./settings-dialog.module.css";
import node from "./nodes-settings.module.css";

const LIST: NodesPage = { k: "list" };
const ABOUT = "The computers your bots work on";
const LOG_LINES = 200;
/** As many runtimes as a line names. */
const SOME = 3;

export type NodesPaneProps = {
  profile: ProfileView;
  state: ProfilesState;
  active: boolean;
  /** What a profile not in use shows above this Mac's own node. */
  idle: ReactNode;
  target?: { page?: NodesPage };
  /** `target` was taken: it opens no page again. */
  onShown?: (target: { page?: NodesPage }) => void;
  /** Something is on screen that leaving would lose: a code, a key. */
  onLogin?: (open: boolean) => void;
  /** Another section's page: a bot, a runtime, the app's own speech model. */
  onOpen: (at: SettingsPage | { section: "voice" }) => void;
};

type Asked = { k: "drain" | "fix" | "remove"; node: string; shown: boolean; /** Each opening starts anew. */ nth: number };

type Shared = {
  p: ProfileView;
  state: ProfilesState;
  data: NodesData;
  bots: BotsData;
  rows: RuntimeRow[];
  local: LocalNode;
  writes: NodeWrites;
  go: (page: NodesPage) => void;
  open: NodesPaneProps["onOpen"];
  ask: (k: Asked["k"], node: string) => void;
  onHeld: (held: boolean) => void;
};

export function NodesPane({ profile: p, state, active, idle, target, onShown, onLogin, onOpen }: NodesPaneProps) {
  const [page, setPage] = useState<NodesPage>(target?.page ?? LIST);
  const [shown, setShown] = useState(target);
  if (target !== shown) {
    setShown(target);
    if (target?.page) setPage(target.page);
  }
  useEffect(() => {
    if (target) onShown?.(target);
  }, [target, onShown]);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [held, setHeld] = useState(false);
  // Another profile is in use now: nothing opened on this one goes to it. This Mac's own node is the app's.
  if (!active) {
    if (page.k !== "list" && !(page.k === "detail" && page.node === "")) setPage(LIST);
    if (asked) setAsked(null);
  }
  useEffect(() => {
    onLogin?.(held);
    return () => onLogin?.(false);
  }, [held, onLogin]);

  const data = useNodes(p, active);
  const bots = useBots(p.id, active);
  const runtimes = useRuntimes(p.id, data.connected, active);
  const rows = rowsOf(runtimes.nodes, [...bots.bots, ...bots.archived]);
  const writes = useNodeWrites(p.id, true);
  const mine = useNode(p.id, active ? (data.mine?.name ?? null) : null, data.connected);
  const known = mine.detail && data.connected && !mine.error && !bots.loading && !bots.error;
  const local = useLocalNode(p, state, mine.detail, {
    on: known ? botsOn(mine.detail!, [...bots.bots, ...bots.archived]) : null,
    gone: active && data.connected && !data.loading && !data.error && !data.mine,
    may: !active || writes.can("remove"),
  });

  const pane = useRef<HTMLDivElement>(null);
  usePageFocus(pane, `${page.k} ${"node" in page ? page.node : ""} ${page.k === "part" ? page.part : ""}`);
  const ask: Shared["ask"] = (k, id) => setAsked((a) => ({ k, node: id, shown: true, nth: (a?.nth ?? 0) + 1 }));
  const shared: Shared = { p, state, data, bots, rows, local, writes, go: setPage, open: onOpen, ask, onHeld: setHeld };

  // An empty id is this Mac's; its speech model, without one, is the first node's.
  const id = "node" in page ? page.node || data.mine?.name || (page.k === "part" ? data.nodes[0]?.name : undefined) || "" : "";
  let body: ReactNode;
  if (page.k === "list") body = <ListPage {...shared} idle={active ? null : idle} />;
  else if (page.k === "add") body = <AddPage {...shared} />;
  else if (!active || (page.k === "detail" && !id && !data.loading)) body = <ThisMac {...shared} idle={active ? null : idle} />;
  else body = <NodePage key={id} {...shared} id={id} page={page} />;
  return (
    <div ref={pane} className={`${own.pane} ${bot.pane}`} data-page={page.k} data-testid="nodes">
      {body}
      {local.dialogs}
      {active && asked && <NodeDialog key={asked.nth} {...shared} {...asked} onClose={() => setAsked((a) => a && { ...a, shown: false })} />}
    </div>
  );
}

// ---- the parts of a page -----------------------------------------------------

/** `leaves`: going back drops what is shown once or typed here, so only the owner does. */
function Back({ children, to, leaves = false }: { children: string; to: () => void; leaves?: boolean }) {
  return leaves ? (
    <button type="button" data-command="node.manage" data-control="nodes-back" className={own.back} onClick={to}>
      <BackLabel>{children}</BackLabel>
    </button>
  ) : (
    <button type="button" data-command="node.view" data-control="nodes-back" className={own.back} onClick={to}>
      <BackLabel>{children}</BackLabel>
    </button>
  );
}

/** Why actions are off: the age of what is shown, or what the key may not do. `rights`: the ones of this page. */
function Off({ writes, since, rights }: { writes: NodeWrites; since: number | null; rights: readonly NodeRight[] }) {
  const refused = rights.filter((r) => writes.denied.has(r));
  if (writes.offline)
    return (
      <div className={styles.idle} role="status" data-testid="nodes-offline">
        <OfflineText since={since} />
      </div>
    );
  if (refused.length > 0)
    return (
      <div className={styles.idle} role="status" data-testid="nodes-denied">
        <span>{mayNotNode(refused)}</span>
      </div>
    );
  return null;
}

/** A share as a bar: `high` when it is close to full. */
function Meter({ label, share, old = false }: { label: string; share: number | null; /** What was last known. */ old?: boolean }) {
  const now = share === null ? 0 : Math.min(100, Math.max(0, share));
  return (
    <svg className={own.meter} viewBox="0 0 100 4" preserveAspectRatio="none" data-over={now >= 85 || undefined} data-old={old || undefined} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={share === null ? undefined : Math.round(now)}>
      <rect width="100" height="4" className={own.track} />
      <rect width={now} height="4" fill="currentcolor" />
    </svg>
  );
}

/** What a node is and does, in a few words. */
function factsOf(n: NodeSummary, now: NodeNow): string[] {
  const { word } = stateOf(n, now.detail);
  const d = now.detail;
  if (word === "Offline") {
    const seen = seenAgo(d?.last_seen_at);
    return ["Offline", ...(d ? [seen ? `last seen ${seen}` : "has not connected yet"] : [])];
  }
  const runs = d ? openRuns(d) : 0;
  return [
    ...(word === "Draining" ? ["Draining"] : []),
    ...(d && skewed(d as NodeView, null) ? ["needs an update"] : []),
    ...(osName(d?.os) ? [osName(d?.os)!] : []),
    ...(d ? [d.bots.length > 0 ? count(d.bots.length, "bot") : "no bots"] : []),
    ...(runs > 0 ? [`${count(runs, "run")} live`] : []),
  ];
}

// ---- the list ----------------------------------------------------------------

function ListPage(p: Shared & { idle: ReactNode }) {
  const { data, writes, go, idle } = p;
  const others = data.nodes.filter((n) => n !== data.mine);
  return (
    <PageShell
      title="Nodes"
      sub={ABOUT}
      actions={
        !idle &&
        !writes.gone.has("add") && (
          <Button data-command="node.view" data-control="node-add" disabled={writes.offline} onClick={() => go({ k: "add" })}>
            + Add node
          </Button>
        )
      }
      foot={APPLIES}
    >
      {idle || <Off writes={writes} since={data.since} rights={others.some((n) => !n.connected) ? ["remove"] : []} />}
      {data.error && <Alert>{data.error}</Alert>}
      {data.loading ? (
        <Waiting testId="nodes">Loading…</Waiting>
      ) : (
        <ul className={own.card} aria-label="Nodes">
          <NodeLine {...p} n={data.mine} here />
          {others.map((n) => (
            <NodeLine key={n.name} {...p} n={n} />
          ))}
        </ul>
      )}
    </PageShell>
  );
}

function NodeLine({ p, state, data, local, writes, go, ask, n, here = false }: Shared & { /** Null: this Mac without a node on the server. */ n: NodeSummary | null; here?: boolean }) {
  const now = useNode(p.id, n?.name ?? null, data.connected);
  const title = n ? data.title(n.name) : "This Mac";
  const s = n ? stateOf(n, now.detail) : null;
  const active = p.id === state.activation.activeId;
  // The app's own node, off or not up yet, says so itself.
  const quiet = here && (!local.on ? !n?.connected : !n || local.state === "failed" || local.state === "waiting");
  const facts = quiet ? [local.status, ...(!local.on && n && now.detail?.bots.length ? [`${count(now.detail.bots.length, "bot")} ${now.detail.bots.length === 1 ? "waits" : "wait"} for it`] : [])] : [...factsOf(n!, now), ...(here && !local.on ? ["not started by this app"] : [])];
  // While the server is away its state is what was last known.
  const old = !data.connected;
  const tone = old && !quiet ? "idle" : quiet ? (local.state === "failed" ? "failed" : local.state === "waiting" ? "warn" : local.on && active ? "ok" : "idle") : s!.tone;
  const load = !quiet && s?.word !== "Offline" ? loadOf(now.sample) : null;
  return (
    <li className={own.line} data-node={n?.name ?? ""}>
      <span className={own.dot} data-tone={tone} aria-hidden="true" />
      <button type="button" data-command="node.view" data-control="node-open" className={own.open} title={n ? `${title} (${n.name})` : title} onClick={() => go({ k: "detail", node: here ? "" : n!.name })}>
        <span className={node.named}>
          <span className={own.name}>{title}</span>
          {here && n && <span className={styles.chip}>This Mac</span>}
        </span>
        <span className={own.facts}>{facts.join(" · ")}</span>
      </button>
      {load?.slice(0, 2).map((m) => (
        <span key={m.label} className={node.load} title={m.detail}>
          <span className={own.quotaText}>
            {m.label} {pctText(m.pct)}
          </span>
          <Meter label={`${m.label} of ${title} in use`} share={m.pct} old={old} />
        </span>
      ))}
      {here ? (
        <input data-command="node.manage" data-control="node-switch" type="checkbox" role="switch" className={styles.switch} aria-label="Run a node on this Mac" checked={local.on} disabled={local.busy} onChange={(e) => local.toggle(e.target.checked)} />
      ) : (
        s?.word === "Offline" &&
        !writes.gone.has("remove") && (
          <Button data-command="node.manage" data-control="node-remove" aria-label={`Remove ${title}`} disabled={!writes.can("remove")} onClick={() => ask("remove", n!.name)}>
            Remove…
          </Button>
        )
      )}
      {!here && load && <span className={node.noSwitch} aria-hidden="true" />}
      <Chevron />
    </li>
  );
}

/** This Mac while it has no node on the server, or its profile is not in use. */
function ThisMac({ p, state, data, local, writes, go, onHeld, idle }: Shared & { idle: ReactNode }) {
  const [typed, setTyped] = useState(false);
  return (
    <PageShell back={<Back to={() => go(LIST)} leaves={typed}>Nodes</Back>} title="This Mac" sub="The computer this app runs on" foot={APPLIES}>
      {idle || <Off writes={writes} since={data.since} rights={[]} />}
      {data.error && <Alert>{data.error}</Alert>}
      <LocalNodePanel
        p={p}
        state={state}
        local={local}
        onHeld={(h) => {
          setTyped(h);
          onHeld(h);
        }}
      />
    </PageShell>
  );
}

// ---- a node's page -------------------------------------------------------------

type OfNode = Shared & {
  n: NodeSummary;
  d: NodeDetail;
  now: NodeNow;
  title: string;
  mine: boolean;
  /** Back to the page above. */
  up: ReactNode;
  back: () => void;
};

function NodePage(p: Shared & { id: string; page: Exclude<NodesPage, { k: "list" } | { k: "add" }> }) {
  const { id, page, data, go, writes } = p;
  const now = useNode(p.p.id, id || null, data.connected);
  const n = data.nodes.find((x) => x.name === id);
  const mine = !!n && n === data.mine;
  const title = n ? data.title(id) : "Node";
  const above: NodesPage = page.k === "detail" ? LIST : { k: "detail", node: mine ? "" : id };
  const back = () => go(above);
  const part = page.k === "part" ? NODE_PARTS.find(([k]) => k === page.part)![1] : page.k === "move" ? "Move bots" : page.k === "key" ? "Change key" : null;
  const up = <Back to={back}>{page.k === "detail" ? "Nodes" : title}</Back>;
  if (!n || !now.detail)
    return (
      <PageShell back={up} title={part ?? title} sub="">
        <Off writes={writes} since={data.since} rights={[]} />
        {data.connected && (data.error || (n && now.error)) ? (
          <Alert>{`${title} could not be read: ${data.error ?? now.error}`}</Alert>
        ) : !n && !data.loading && data.connected ? (
          <p className={styles.hint}>{id ? "This node is not there any more." : "No nodes on this server yet."}</p>
        ) : data.connected ? (
          <Waiting>Loading…</Waiting>
        ) : (
          <p className={styles.hint}>Nothing is known of it yet.</p>
        )}
      </PageShell>
    );
  const of: OfNode = { ...p, n, d: now.detail, now, title, mine, up, back };
  if (page.k === "detail") return <Overview {...of} />;
  if (page.k === "move") return <MovePage {...of} />;
  if (page.k === "key") return <KeyPage {...of} />;
  switch (page.part) {
    case "bots":
      return <BotsPart {...of} />;
    case "runtimes":
      return <RuntimesPart {...of} />;
    case "services":
      return <ServicesPart {...of} />;
    case "speech":
      return <SpeechPart {...of} />;
    case "labels":
      return <LabelsPart {...of} />;
    case "logs":
      return <LogsPart {...of} />;
  }
}

const icons = {
  move: [["path", { d: "M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13" }]],
  key: [["circle", { cx: 5.5, cy: 10.5, r: 2.75 }], ["path", { d: "M7.5 8.5 13 3M10.75 5.25l2 2" }]],
  fix: [["path", { d: "M13 8a5 5 0 1 1-1.5-3.55M13 2.5V5h-2.5" }]],
  remove: actionIcons.archive,
} as const satisfies Record<string, Icon>;

function Link({ label, part, go, id, children }: { label: string; part: NodePart; id: string; go: Shared["go"]; children: ReactNode }) {
  return (
    <button type="button" data-command="node.view" data-control="node-part" data-part={part} className={bot.link} onClick={() => go({ k: "part", node: id, part })}>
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

/** The model it transcribes with, and whether it is there: `Parakeet v2 · ready`. */
function speechText(d: NodeDetail): string {
  const s = sttOf(d);
  if (!s) return "";
  const m = s.models.find((x) => x.id === s.active);
  const p = m && percent(m);
  const how = !m ? "" : m.status === "installed" ? "ready" : m.status === "downloading" ? `downloading${p === null ? "" : ` ${p}%`}` : m.status === "error" ? "the download failed" : "not downloaded yet";
  return [inUse(s), how].filter(Boolean).join(" · ");
}

function versionText(d: NodeDetail, server: string | null): string {
  const mine = release(buildVersion(d as NodeView));
  if (!mine) return "";
  const theirs = release(server);
  const v = /^\d/.test(mine) ? `v${mine}` : mine;
  if (skewed(d as NodeView, null)) return `${v} · too old for this server, gets no new work`;
  return theirs ? `${v} · ${theirs === mine ? "up to date" : `the server runs ${/^\d/.test(theirs) ? "v" : ""}${theirs}`}` : v;
}

/** What it signs in with: the key it made when it joined, else how many it was given. */
const keysOf = (d: NodeDetail) => (d.pubkey ? keyText(d as NodeView) : d.keys > 0 ? count(d.keys, "key") : "");

function Load({ sample, title, old }: { sample: NodeSample | null; title: string; old: boolean }) {
  const load = loadOf(sample);
  if (!load) return null;
  return (
    <dl className={node.glance} data-testid="node-load">
      {load.map((m) => (
        <div key={m.label} className={node.cell}>
          <dt>{m.label}</dt>
          <dd>{m.detail || pctText(m.pct)}</dd>
          <dd className={node.cellBar}>
            <Meter label={`${m.label} of ${title} in use`} share={m.pct} old={old} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Overview(p: OfNode) {
  const { n, d, now, title, mine, up, data, writes, local, rows, go, ask } = p;
  const [typed, setTyped] = useState(false);
  const id = mine ? "" : n.name;
  const s = stateOf(n, d);
  const offline = s.word === "Offline";
  const has = (r: NodeRight) => !writes.gone.has(r);
  const seen = seenAgo(d.last_seen_at);
  const connected = connectedSince(d);
  const since = connected === null ? null : `since ${when(connected)}`;
  const here = rows.filter((r) => r.node.name === n.name);
  const runs = nodeRuns(now.sample);
  const live = openRuns(d);
  const items: ActionItem[] = [
    ...(has("move") ? [{ label: pic(icons.move, "Move bots…"), disabled: !writes.can("move") || d.bots.length === 0, onSelect: () => go({ k: "move", node: id }) }] : []),
    ...(has("key") ? [{ label: pic(icons.key, "Change key…"), disabled: !writes.can("key"), onSelect: () => go({ k: "key", node: id }) }] : []),
    // The server refuses it for a node that is connected.
    ...(has("fix") ? [{ label: pic(icons.fix, "Fix stuck runs…"), disabled: !writes.can("fix") || n.connected, onSelect: () => ask("fix", n.name) }] : []),
  ];
  // The app enrolled this Mac: it also forgets the key here.
  const remove = mine && local.remove ? local.remove : has("remove") ? () => ask("remove", n.name) : null;
  if (remove) items.push(...(items.length > 0 ? (["separator"] as const) : []), { label: pic(icons.remove, "Remove…"), danger: true, disabled: !writes.can("remove"), onSelect: remove });
  return (
    <PageShell
      back={typed ? <Back to={p.back} leaves>Nodes</Back> : up}
      title={title}
      sub={!data.connected ? `Last known: ${s.word.toLowerCase()}` : offline ? ["Offline", seen ? `last seen ${seen}` : "has not connected yet"].join(" · ") : [s.word, since, ...(live > 0 ? [`${count(live, "run")} live`] : [])].filter(Boolean).join(" · ")}
      actions={
        <>
          {n.state === "draining"
            ? has("undrain") && (
                <Button data-command="node.manage" data-control="node-undrain" variant="primary" disabled={!writes.can("undrain")} busy={writes.busy(`undrain ${n.name}`)} onClick={() => void writes.run(`undrain ${n.name}`, { type: "undrainNode", node: n.name }, () => `${title} takes new work again`)}>
                  Undrain
                </Button>
              )
            : has("drain") && (
                <Button data-command="node.manage" data-control="node-drain" disabled={!writes.can("drain")} onClick={() => ask("drain", n.name)}>
                  Drain
                </Button>
              )}
          {items.length > 0 && <ActionMenu data-command="node.manage" label={`More actions for ${title}`} items={items} />}
        </>
      }
      foot={APPLIES}
    >
      <Off writes={writes} since={now.since} rights={["drain", "undrain", "move", "key", "fix", "remove"]} />
      {n.state === "draining" && (
        <div className={styles.idle} role="note">
          <span>
            Draining: no new task or scheduled run starts here{d.stop_services ? ", and its services are stopped" : ""}.{live > 0 ? ` ${count(live, "run")} still ${live === 1 ? "finishes" : "finish"}.` : ""}
          </span>
        </div>
      )}
      {!offline && <Load sample={now.sample} title={title} old={!data.connected} />}
      <div className={`${own.card} ${bot.rows}`}>
        <Link label="Bots" part="bots" id={id} go={go}>
          <Text text={d.bots.join(", ")} none="None" />
        </Link>
        <Link label="Runtimes" part="runtimes" id={id} go={go}>
          {here.length === 0 ? (
            <Text text="" none={d.connected ? "None" : "Not known"} />
          ) : (
            <span className={node.dots}>
              {[...here].sort((x, y) => Number(!!y.problem) - Number(!!x.problem)).slice(0, here.length > SOME ? SOME - 1 : SOME).map((r) => (
                <span key={r.id} className={node.dotted} title={r.problem ? `${r.title}: ${r.problem}` : r.title}>
                  <span className={own.dot} data-tone={toneOf(r)} aria-hidden="true" />
                  <span className={bot.linkText}>{r.title}</span>
                </span>
              ))}
              {here.length > SOME && <span className={node.rest}>and {here.length - SOME + 1} more</span>}
            </span>
          )}
        </Link>
        <Link label="Services" part="services" id={id} go={go}>
          <Text text={d.services.length > 0 ? `${d.services.join(", ")}${runs.service > 0 ? ` · ${runs.service} running` : ""}` : ""} none="None" />
        </Link>
        <Link label="Speech-to-text" part="speech" id={id} go={go}>
          <Text text={speechText(d)} none="Not known" />
        </Link>
        <Link label="Labels" part="labels" id={id} go={go}>
          <Text text={d.labels.join(", ")} none="None" />
        </Link>
        <Link label="Logs" part="logs" id={id} go={go}>
          <Text text={`Last ${LOG_LINES} lines`} none="" />
        </Link>
        <div className={node.fact}>
          <span className={bot.linkLabel}>Version</span>
          <Text text={versionText(d, now.server)} none="Not known" />
        </div>
        {!(mine && p.p.node.enrollment) && (
          <div className={node.fact}>
            <span className={bot.linkLabel}>Key</span>
            <Text text={keysOf(d)} none="None" />
          </div>
        )}
      </div>
      {mine && (
        <LocalNodePanel
          p={p.p}
          state={p.state}
          local={local}
          onHeld={(h) => {
            setTyped(h);
            p.onHeld(h);
          }}
        />
      )}
      {data.error && <Alert>{data.error}</Alert>}
    </PageShell>
  );
}

// ---- what is on it -------------------------------------------------------------

function BotsPart({ d, n, title, up, now, writes, bots, open }: OfNode) {
  const on = botsOn(d, [...bots.bots, ...bots.archived]);
  return (
    <PageShell back={up} title="Bots" sub={`Who works on ${title}`}>
      <Off writes={writes} since={now.since} rights={[]} />
      {d.bots.length === 0 && <p className={styles.hint}>No bot works here.</p>}
      {d.bots.length > 0 && (
        <ul className={own.card} aria-label="Bots">
          {d.bots.map((name) => {
            const b = bots.bots.find((x) => x.name === name);
            const home = !b || (nodesOf(b)[0] ?? n.name) === n.name;
            return (
              <li key={name} className={own.line}>
                <button type="button" data-command="node.view" data-control="node-bot" className={own.open} title={name} onClick={() => open({ section: "bots", page: { k: "detail", name } })}>
                  <span className={own.name}>{name}</span>
                  <span className={own.facts}>{[home ? "Lives here" : "Lives elsewhere, may work here", on.only.includes(name) ? "" : home ? "may also work elsewhere" : ""].filter(Boolean).join(" · ")}</span>
                </button>
                <Chevron />
              </li>
            );
          })}
        </ul>
      )}
      {d.archived_bots.length > 0 && <p className={styles.hint}>Archived, and still tied to it: {d.archived_bots.join(", ")}.</p>}
    </PageShell>
  );
}

function RuntimesPart({ n, title, up, now, writes, rows, open }: OfNode) {
  const here = rows.filter((r) => r.node.name === n.name);
  return (
    <PageShell back={up} title="Runtimes" sub={`The tools and logins on ${title}`}>
      <Off writes={writes} since={now.since} rights={[]} />
      {here.length === 0 ? (
        <p className={styles.hint}>{n.connected ? "No runtime here yet. Add one under Runtimes." : "What is on it is known once it is connected."}</p>
      ) : (
        <ul className={own.card} aria-label="Runtimes">
          {here.map((r) => (
            <li key={r.id} className={own.line}>
              <span className={own.dot} data-tone={toneOf(r)} aria-hidden="true" />
              <button type="button" data-command="node.view" data-control="node-runtime" className={own.open} title={r.title} onClick={() => open({ section: "runtimes", page: { k: "detail", name: r.r.name, node: n.name } })}>
                <span className={own.name}>{r.title}</span>
                <span className={own.facts}>{[r.group === "offline" ? "its node is offline" : (r.problem ?? (r.group === "off" ? "turned off" : "Working")), ...r.facts].join(" · ")}</span>
              </button>
              <Chevron />
            </li>
          ))}
        </ul>
      )}
    </PageShell>
  );
}

const SERVICE_TONE = { ok: "ok", warn: "warn", failed: "failed", idle: "idle" } as const;

function ServicesPart({ d, title, up, now, writes }: OfNode) {
  const all = useView({ kind: "services.list" });
  return (
    <PageShell back={up} title="Services" sub={`What ${title} keeps running for its bots`}>
      <Off writes={writes} since={now.since} rights={[]} />
      {all?.status === "error" && <Alert>{`How they are could not be read: ${all.error ?? "no reason was given"}`}</Alert>}
      {d.services.length === 0 ? (
        <p className={styles.hint}>No service runs here.</p>
      ) : (
        <ul className={own.card} aria-label="Services">
          {d.services.map((name) => {
            const s = all?.services.find((x) => x.name === name);
            return (
              <li key={name} className={own.line}>
                <span className={own.dot} data-tone={s && !writes.offline ? SERVICE_TONE[serviceTone(s)] : "idle"} aria-hidden="true" />
                <span className={node.static}>
                  <span className={own.name} title={name}>
                    {name}
                  </span>
                  <span className={own.facts}>{s ? [stateWord(s), s.bot || s.owner, s.schedule].filter(Boolean).join(" · ") : "–"}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {d.tunnels > 0 && <p className={styles.hint}>{count(d.tunnels, "tunnel")} open.</p>}
    </PageShell>
  );
}

function SpeechPart({ n, title, mine, up, now, writes, open }: OfNode) {
  const q = useNodeStt(n.name);
  const v = q.data;
  const id = `speech ${n.name}`;
  const may = writes.can("speech");
  const off = !may || writes.busy(id);
  const name = (m: string) => v?.models.find((x) => x.id === m)?.label ?? m;
  // It fetches a model by itself only when that is set by name.
  const waits = (m: string) => !n.connected && !!v && needsInstall(v, m);
  const choose = async (m: string) => {
    if (!v) return;
    const done = await writes.run(id, { type: "setNodeStt", node: n.name, ...(waits(m) ? { model: m } : pickBody(v, m)) }, () => `${title} transcribes with ${name(m)}`);
    // Going back to the default names no model to fetch.
    if (done && n.connected && needsInstall(v, m)) await writes.run(id, { type: "installNodeStt", node: n.name, model: m }, () => `${title} downloads ${name(m)}`);
  };
  return (
    <PageShell back={up} title="Speech-to-text" sub={`How ${title} reads voice messages`} foot={APPLIES}>
      <Off writes={writes} since={now.since} rights={["speech"]} />
      <p className={styles.hint}>
        Voice messages to the bots on {title} are transcribed there with this model.{" "}
        {mine ? "Dictation in this app has a model of its own" : "Dictation in this app runs on this Mac with a model of its own"}, under{" "}
        <Button data-command="node.view" data-control="node-voice" variant="link" className={node.inline} onClick={() => open({ section: "voice" })}>
          Voice
        </Button>
        .
      </p>
      {!n.connected && !writes.offline && <p className={styles.hint}>{title} is offline. The model you pick is used from when it is back; downloads wait until then.</p>}
      {q.isError && <Alert>{q.error?.message ?? "It could not be read."}</Alert>}
      {!v && !q.isError && (q.isPending ? <Waiting>Loading…</Waiting> : <p className={styles.hint}>It has not said which models it can run.</p>)}
      {v && (
        <Panel aria-label="Node speech model">
          {v.models.length === 0 ? (
            <p className={styles.hint}>It has not said which models it can run.</p>
          ) : writes.gone.has("speech") ? (
            <p className={styles.hint}>Set to {inUse(v)}. This server is too old to change it here.</p>
          ) : (
            <ModelList
              view={v}
              current={v.active}
              pickUninstalled
              busy={off}
              away={!may || !n.connected}
              label={`Speech model on ${title}`}
              actions={{
                onUse: (m) => void choose(m),
                onDownload: (m) => void writes.run(id, { type: "installNodeStt", node: n.name, model: m }, () => `${title} downloads ${name(m)}`),
                onCancel: (m) => void writes.run(id, { type: "cancelNodeStt", node: n.name, model: m }, () => `The download of ${name(m)} is cancelled`),
                onRemove: (m) => void writes.run(id, { type: "removeNodeStt", node: n.name, model: m }, () => `${name(m)} is removed from ${title}`),
              }}
            />
          )}
          {!writes.gone.has("speech") && v.configured === v.default && !waits(v.default) && (
            <Row label="Default" hint={`Set to ${name(v.default)}, so it stays on it when the default changes`}>
              <Button data-command="node.manage" data-control="node-speech-default" variant="ghost" disabled={off} onClick={() => void choose(v.default)}>
                Follow the default
              </Button>
            </Row>
          )}
        </Panel>
      )}
    </PageShell>
  );
}

function LabelsPart({ n, d, title, up, now, writes }: OfNode) {
  const [typed, setTyped] = useState("");
  const id = `labels ${n.name}`;
  const off = !writes.can("labels") || writes.busy(id);
  const name = typed.trim();
  const edit = async (add: string[], remove: string[]) => {
    if (await writes.run(id, { type: "labelNode", node: n.name, add, remove }, () => (add[0] ? `${title} has the label ${add[0]}` : `The label ${remove[0]} is gone from ${title}`)))
      // The next one may be typed already.
      if (add.length > 0) setTyped((t) => (t.trim() === add[0] ? "" : t));
  };
  return (
    <PageShell back={up} title="Labels" sub={`What ${title} is good for`} foot={APPLIES}>
      <Off writes={writes} since={now.since} rights={["labels"]} />
      {d.labels.length === 0 ? (
        <p className={styles.hint}>No label yet. They are for your own overview: a word like gpu, or a pair like room=lab.</p>
      ) : (
        <ul className={bot.chips} aria-label="Labels">
          {d.labels.map((x) => (
            <li key={x} className={bot.chip}>
              <span className={bot.chipText} title={x}>
                {x}
              </span>
              {!writes.gone.has("labels") && (
                <button data-command="node.manage" data-control="node-label-remove" type="button" aria-label={`Remove ${x}`} disabled={off} onClick={() => void edit([], [x])}>
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M4 4l8 8M12 4l-8 8" />
                  </svg>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!writes.gone.has("labels") && (
        <Panel aria-label="Add a label">
          <form
            data-command="node.manage"
            className={bot.add}
            onSubmit={(e) => {
              e.preventDefault();
              if (name && !off && !d.labels.includes(name)) void edit([name], []);
            }}
          >
            <Input data-command="node.manage" className={styles.input} aria-label="New label" placeholder="gpu, room=lab" value={typed} disabled={!writes.can("labels")} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
            <Button data-control="node-label-add" type="submit" disabled={!writes.can("labels") || !name || d.labels.includes(name)} busy={writes.busy(id)}>
              Add
            </Button>
          </form>
        </Panel>
      )}
    </PageShell>
  );
}

function LogsPart({ n, title, up, now, writes }: OfNode) {
  const spec = { kind: "node.logs", node: n.name, lines: LOG_LINES } as const;
  const q = useView(spec);
  const touch = useHubTouch();
  const box = useRef<HTMLPreElement>(null);
  const text = q?.log?.join("\n") ?? null;
  // The newest line is at the end.
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  const reading = q?.status === "loading";
  return (
    <PageShell
      back={up}
      title="Logs"
      sub={`The last ${LOG_LINES} lines ${title} wrote`}
      actions={
        <Button data-command="node.view" data-control="node-logs-refresh" disabled={writes.offline || !n.connected} busy={reading && text !== null} onClick={() => touch(spec, { force: true })}>
          Refresh
        </Button>
      }
    >
      <Off writes={writes} since={now.since} rights={[]} />
      {q?.status === "error" && !writes.offline && <Alert>{n.connected ? `The log could not be read: ${withoutHints(q.error ?? "no reason was given")}` : `${title} is offline, so its log cannot be read.`}</Alert>}
      {text === null ? (
        q?.status !== "error" && (writes.offline ? <p className={styles.hint}>The log is read when the server is back.</p> : <Waiting>Loading…</Waiting>)
      ) : text ? (
        <pre ref={box} className={node.log} tabIndex={0} aria-label={`Log of ${title}`} data-testid="node-log">
          {text}
        </pre>
      ) : (
        <p className={styles.hint}>It wrote nothing yet.</p>
      )}
    </PageShell>
  );
}

// ---- moving its bots -------------------------------------------------------------

function MovePage(p: OfNode) {
  const { n, title, up, now, writes, data, bots, go, mine } = p;
  const toast = useToast();
  const services = useView({ kind: "services.list" });
  const [to, setTo] = useState("");
  const [stop, setStop] = useState(false);
  const [plan, setPlan] = useState<NodeMigration | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const round = useRef(0);
  useEffect(() => () => void (round.current = -1), []);
  // The server refuses one that is draining.
  const others = data.nodes.filter((x) => x.name !== n.name && x.state !== "draining");
  const target = others.find((x) => x.name === to);
  // A service that this node may still run does not keep its bot here: the question before the move says so.
  const heldBack = (b: NodeMigration["bots"][number]) => (b.may_still_run ?? []).length > 0;
  const move = (dryRun: boolean, where: string, stopping: boolean) => writes.send<NodeMigration>({ type: "migrateNode", node: n.name, to: where, why: "moved in Settings", dryRun, stop: stopping, ...(dryRun || plan?.bots.some(heldBack) ? { oldNodeStopped: true } : {}) });
  /** Asks the server what would move; null: it did not say. */
  const check = async (where: string, stopping: boolean): Promise<NodeMigration | null> => {
    const mineNow = ++round.current;
    setChecking(true);
    setProblem(null);
    setPlan(null);
    try {
      const got = await move(true, where, stopping);
      if (round.current !== mineNow) return null;
      setPlan(got);
      return got;
    } catch (e) {
      if (round.current === mineNow) setProblem(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (round.current === mineNow) setChecking(false);
    }
  };
  const homes = bots.bots.filter((b) => nodesOf(b)[0] === n.name);
  const names = plan ? plan.bots.map((b) => b.bot) : homes.map((b) => b.name);
  const blocked = plan?.bots.filter((b) => !b.ok) ?? [];
  // What it stops is known before it can be pressed.
  const known = services?.status === "ready" && !bots.loading && !bots.error && !!plan?.bots.every((m) => bots.bots.some((b) => b.name === m.bot));
  const servicesOf = (of: string) => (services?.services ?? []).filter((s) => s.bot === of || s.owner === `bot:${of}`).map((s) => ({ name: s.name, node: (s.node ?? s.status.dispatcher ?? n.name).replace(/^node:/, "") }));
  const effect = (name: string) => {
    const b = bots.bots.find((x) => x.name === name);
    const m = plan?.bots.find((x) => x.bot === name);
    if (!b || !m || !target) return null;
    return nodesEffect({ ...b, live_run: m.live_run } as typeof b, nodesOf(b), [to], servicesOf(name), bots.runsOf(name), data.title)?.join(" ");
  };
  const mover = (m: NodeMigration["bots"][number]) => {
    const may = nodesOf(bots.bots.find((x) => x.name === m.bot) ?? {});
    return { ...m, wide: may.length > 1, loses: may.filter((x) => x !== n.name && x !== to).map(data.title), services: servicesOf(m.bot).map((s) => ({ name: s.name, here: s.node === to })) };
  };
  const says = plan && target ? moveBotsAsk(title, data.title(to), plan.bots.map(mover)) : null;
  const press = async () => {
    // As it is now: a run may have started since.
    const got = await check(to, stop);
    if (got && got.bots.length > 0 && got.bots.every((b) => b.ok)) setAsking(true);
  };
  const live = plan?.bots.some((b) => b.live_run !== null) ?? false;
  const list = (
    <ul className={own.card} aria-label="Bots">
      {names.map((name) => {
        const m = plan?.bots.find((x) => x.bot === name);
        return (
          <li key={name} className={own.line}>
            <span className={own.dot} data-tone={!m ? "idle" : m.ok ? "ok" : "failed"} aria-hidden="true" />
            <span className={node.static}>
              <span className={own.name} title={name}>
                {name}
              </span>
              <span className={node.effect}>{!m ? "Choose where it goes" : m.ok ? effect(name) : m.problems.map(withoutHints).map((x) => x.replace(/^live run \d+$/, "It is working right now")).join(". ")}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
  return (
    <PageShell
      back={up}
      title="Move bots"
      sub={`Every bot that lives on ${title} goes to another node`}
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>{blocked.length > 0 ? `${count(blocked.length, "bot")} cannot move, so none does.` : "Asks first: their sessions start over."}</span>
          {!writes.gone.has("move") && (
            <Button data-command="node.manage" data-control="node-move-go" variant="primary" disabled={!writes.can("move") || !plan || plan.bots.length === 0 || blocked.length > 0 || !known} busy={checking && !!to} onClick={() => void press()}>
              Move…
            </Button>
          )}
        </div>
      }
    >
      <Off writes={writes} since={now.since} rights={["move"]} />
      {problem && <Alert>{problem}</Alert>}
      {services?.status === "error" && <Alert>The services could not be read, so what this would stop is not known. Try again in a moment.</Alert>}
      {names.length === 0 && bots.connected && !bots.loading ? (
        <p className={styles.hint}>No bot lives on {title}.</p>
      ) : others.length === 0 ? (
        <p className={styles.hint}>There is no other node that takes bots. Add one first, or undrain one.</p>
      ) : (
        <>
          <Panel aria-label="Move to">
            <Row label="Move to" hint={target && !target.connected ? "It is offline: they start when it is back." : undefined}>
              <Select
                data-command="node.manage"
                ariaLabel="Move to"
                value={to}
                disabled={!writes.can("move")}
                options={[...(to ? [] : [{ value: "", label: "Choose a node" }]), ...others.map((x) => ({ value: x.name, label: `${data.title(x.name)}${x.connected ? "" : " (offline)"}` }))]}
                onChange={(v) => {
                  if (!v) return;
                  setTo(v);
                  void check(v, stop);
                }}
              />
            </Row>
            {(live || stop) && (
              <label className={styles.toggle}>
                <input
                  data-command="node.manage"
                  type="checkbox"
                  checked={stop}
                  disabled={!writes.can("move")}
                  onChange={(e) => {
                    setStop(e.target.checked);
                    void check(to, e.target.checked);
                  }}
                />
                <span>End what they are running now</span>
              </label>
            )}
          </Panel>
          {list}
        </>
      )}
      <AlertDialog
        data-command="node.manage"
        open={asking && says !== null}
        onOpenChange={(o) => !o && setAsking(false)}
        title={says?.title ?? ""}
        className={ask.dialog}
        description={writes.offline ? "The server is offline. Nothing is sent, now or later." : says && <AskList {...says} />}
        confirmLabel={says?.confirm ?? "Move"}
        confirmDisabled={!writes.can("move") || !known || !plan}
        onConfirm={async () => {
          // What it said it would stop is what it stops.
          const now = await move(true, to, stop);
          const same = (of: NodeMigration | null) => JSON.stringify(of?.bots.map((b) => [b.bot, b.live_run, b.ok, b.may_still_run ?? []]));
          if (same(now) !== same(plan)) {
            setPlan(now);
            throw new Error("Something changed since you opened this. Read it again before you move them.");
          }
          try {
            const done = await move(false, to, stop);
            toast.success(`${count(done.moved.length, "bot")} now on ${data.title(to)}`, undefined, aboutNode(n.name));
          } catch (e) {
            // Some may have moved before it stopped.
            void writes
              .send<NodeMigration>({ type: "migrateNode", node: n.name, to, why: "moved in Settings", dryRun: true, stop, oldNodeStopped: true })
              .then((got) => round.current !== -1 && setPlan(got))
              .catch(() => undefined);
            throw e;
          }
          go({ k: "detail", node: mine ? "" : n.name });
        }}
      />
    </PageShell>
  );
}

// ---- its key ---------------------------------------------------------------------

const GRACE = [
  { value: "3600", label: "Work for 1 more hour" },
  { value: "600", label: "Work for 10 more minutes" },
  { value: "0", label: "Stop working now" },
];

function KeyPage({ n, d, title, mine, p, go, now, writes, onHeld }: OfNode) {
  const api = useAxe();
  const toast = useToast();
  const [grace, setGrace] = useState(GRACE[0]!.value);
  const [asking, setAsking] = useState(false);
  /** Shown once: it is nowhere but here, and goes with the page. */
  const [made, setMade] = useState<(NodeKey & { /** When (s). */ at: number }) | null>(null);
  const [using, setUsing] = useState(false);
  const [making, setMaking] = useState(false);
  // From the press on: the reply is the only place the key is in.
  useEffect(() => {
    onHeld(making || made !== null);
    return () => onHeld(false);
  }, [making, made, onHeld]);
  const says = changeKeyAsk(title, d, Number(grace));
  const back = () => go({ k: "detail", node: mine ? "" : n.name });
  const copy = (text: string, said: string) => void api.copyText(text).then((r) => (r.ok ? toast.success(said) : toast.error("Could not copy it")));
  const start = made && `install -m 600 /dev/stdin ~/.config/axe/node.token   # paste the key, then Ctrl-D\nAXE_SERVER=${addressOf(p, made.server)} AXE_TOKEN_FILE=~/.config/axe/node.token axe node`;
  // The app starts this one itself, with the key it keeps.
  const ours = mine && p.server.mode === "local" && p.node.enabled;
  const keepHere = async () => {
    setUsing(true);
    try {
      await unwrap(api.updateProfile(p.id, { nodeKey: made!.secret }));
      toast.success(`${title} starts with its new key`, "The app reconnects for a moment.", aboutNode(n.name));
      back();
    } catch (e) {
      toast.error("The new key was not saved", e instanceof Error ? e.message : String(e), aboutNode(n.name));
    } finally {
      setUsing(false);
    }
  };
  if (made)
    return (
      <PageShell back={<Back to={back} leaves>{title}</Back>} title="New key" sub={`For ${title}, shown only now`} foot={<div className={own.foot}><span className={styles.hint}>It is gone when you leave this page.</span><Button data-command="node.manage" data-control="node-key-done" variant="primary" onClick={back}>Done</Button></div>}>
        <div data-sealed-form="" className={node.once}>
          <div className={node.command}>
            <code data-testid="node-key">{made.secret}</code>
            <Button data-command="clipboard.copy" data-control="node-key-copy" aria-label="Copy the new key" onClick={() => copy(made.secret, "Key copied")}>
              Copy
            </Button>
          </div>
        </div>
        <p className={styles.hint}>{made.old_tokens.length === 0 ? "It had no other key." : made.grace_seconds > 0 ? `The old ${made.old_tokens.length === 1 ? "one stops" : "ones stop"} working at ${when(made.at + made.grace_seconds)}.` : `The old ${made.old_tokens.length === 1 ? "one has" : "ones have"} stopped working.`}</p>
        {ours ? (
          <Panel aria-label="Use it">
            <Row label="Use it on this Mac" hint="The app keeps it and restarts the node with it.">
              <Button data-command="node.manage" data-control="node-key-use" busy={using} onClick={() => void keepHere()}>
                Use it here
              </Button>
            </Row>
          </Panel>
        ) : (
          <>
            <p className={own.effect}>On {title}, save it and start the node with it:</p>
            <div className={node.command}>
              <pre>{start}</pre>
              <Button data-command="clipboard.copy" data-control="node-start-copy" aria-label="Copy the commands" onClick={() => copy(start!, "Commands copied")}>
                Copy
              </Button>
            </div>
          </>
        )}
      </PageShell>
    );
  return (
    <PageShell
      back={<Back to={back}>{title}</Back>}
      title="Change key"
      sub={`What ${title} signs in with`}
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>Asks first.</span>
          {!writes.gone.has("key") && (
            <Button data-command="node.manage" data-control="node-key-go" variant="primary" disabled={!writes.can("key")} onClick={() => setAsking(true)}>
              Change key…
            </Button>
          )}
        </div>
      }
    >
      <Off writes={writes} since={now.since} rights={["key"]} />
      <Panel aria-label="Key">
        <Row label="Now">
          <code title={d.pubkey ?? undefined}>{keysOf(d) || "None"}</code>
        </Row>
        <Row label="Old keys" hint={d.pubkey ? "The key it made when it joined always stays." : undefined}>
          <Select data-command="node.manage" ariaLabel="Old keys" value={grace} options={GRACE} disabled={!writes.can("key")} onChange={setGrace} />
        </Row>
      </Panel>
      <p className={styles.hint}>{d.pubkey ? "This node made its own key when it joined, so it needs no new one to go on. Make one only to start it with a key file." : "The new key is shown once. The node has to be started with it."}</p>
      <AlertDialog
        data-command="node.manage"
        open={asking}
        onOpenChange={setAsking}
        title={says.title}
        description={writes.offline ? "The server is offline. Nothing is sent, now or later." : says.description}
        confirmLabel={says.confirm}
        confirmDisabled={!writes.can("key")}
        onConfirm={async () => {
          setMaking(true);
          try {
            const got = await writes.send<NodeKey>({ type: "rotateNodeKey", node: n.name, graceSeconds: Number(grace) });
            setMade({ ...got, at: Date.now() / 1000 });
          } finally {
            setMaking(false);
          }
        }}
      />
    </PageShell>
  );
}

// ---- adding one --------------------------------------------------------------------

type Waited = { code: NodeJoinCode; before: ReadonlySet<string> };

/** Where another computer finds the server: the address it says it has, else the one this app uses. */
const addressOf = (p: ProfileView, said: string | null) => said ?? (p.server.mode === "remote" ? p.server.url : `http://${p.server.listen}`);

/** The address only this computer reaches. */
const loopback = (server: string) => /^https?:\/\/(127\.|localhost|\[::1\])/.test(server);

function AddPage({ p, data, writes, go, onHeld }: Shared) {
  const api = useAxe();
  const toast = useToast();
  const uid = useId();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** Shown once: it is nowhere but here, and goes with the page. */
  const [waited, setWaited] = useState<Waited | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [joined, setJoined] = useState<string | null>(null);
  const waiting = waited !== null && joined === null;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [waiting]);
  // The one that was not there when the code was made.
  if (waited && !joined) {
    const fresh = data.nodes.filter((n) => !waited.before.has(n.name));
    const asked = waited.code.name;
    const found = asked ? fresh.find((n) => n.name === asked || n.name.startsWith(`${asked}-`)) : fresh[0];
    if (found) setJoined(found.name);
  }
  useEffect(() => {
    onHeld(busy || waiting);
    return () => onHeld(false);
  }, [busy, waiting, onHeld]);
  const node_ = joined ? data.nodes.find((n) => n.name === joined) : undefined;
  const code = waited?.code;
  const server = addressOf(p, code?.server ?? null);
  // A server without a public address leaves its place in the command open.
  const command = code?.command.replace("<server>", () => server) ?? "";
  const left = code ? timeLeft(new Date(code.expires_at * 1000).toISOString(), now) : null;
  const over = !!code && code.expires_at * 1000 <= now;
  const make = async () => {
    if (busy || !writes.can("add") || data.loading || data.error) return;
    setBusy(true);
    setProblem(null);
    const before = new Set(data.nodes.map((n) => n.name));
    try {
      const made = await writes.send<NodeJoinCode>({ type: "createJoinCode", ...(name.trim() ? { name: name.trim() } : {}) });
      setJoined(null);
      setNow(Date.now());
      setWaited({ code: made, before });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string) => (
    <Button data-command="node.manage" data-control="node-code" variant="primary" disabled={!writes.can("add") || data.loading || !!data.error} busy={busy} onClick={() => void make()}>
      {label}
    </Button>
  );
  return (
    <PageShell
      back={<Back to={() => go(LIST)} leaves={waiting}>Nodes</Back>}
      title="Add node"
      sub="Another computer for your bots to work on"
      foot={
        <div className={own.foot}>
          <span className={styles.hint}>{joined ? "" : waited ? "The code is gone when you leave this page." : "The code works once, for 10 minutes."}</span>
          {joined ? (
            <Button data-command="node.view" data-control="node-joined" variant="primary" onClick={() => go({ k: "detail", node: joined })}>
              Show {data.title(joined)}
            </Button>
          ) : waited ? (
            over && button("Make a new code")
          ) : (
            !writes.gone.has("add") && button("Make a join code")
          )}
        </div>
      }
    >
      <Off writes={writes} since={data.since} rights={["add"]} />
      {problem && <Alert>{problem}</Alert>}
      {data.error && <Alert>{data.error}</Alert>}
      {!waited ? (
        <Panel aria-label="New node">
          <Row label="Name" hint="Empty: the computer's own name.">
            <form
              data-command="node.manage"
              onSubmit={(e) => {
                e.preventDefault();
                void make();
              }}
            >
              <Input data-command="node.manage" id={`${uid}-name`} className={styles.input} aria-label="Name" placeholder="workshop" value={name} disabled={!writes.can("add")} autoComplete="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />
            </form>
          </Row>
        </Panel>
      ) : (
        <>
          {!joined && (
            <>
              <p className={own.effect}>Run this on the other computer. It needs axe installed.</p>
              <div className={node.once} data-sealed-form="">
                <div className={node.command} data-over={over || undefined}>
                  <code data-testid="join-command">{command}</code>
                  <Button data-command="clipboard.copy" data-control="node-code-copy" aria-label="Copy the command" disabled={over} onClick={() => void api.copyText(command).then((r) => (r.ok ? toast.success("Command copied") : toast.error("Could not copy it")))}>
                    Copy
                  </Button>
                </div>
              </div>
              {loopback(server) && <p className={styles.hint}>That address only works on this computer.{p.server.mode === "local" ? " Give the server one that others can reach under Connection first." : ""}</p>}
            </>
          )}
          <div className={styles.idle} role="status" data-testid="node-waiting" data-state={joined ? (node_?.connected ? "connected" : "joined") : over ? "over" : "waiting"}>
            {joined ? (
              node_?.connected ? (
                <span>{data.title(joined)} is connected. Give it a runtime, and bots can work there.</span>
              ) : (
                <span>
                  {data.title(joined)} has joined. Start it there with <code className={styles.mono}>axe node</code>.
                </span>
              )
            ) : over ? (
              <span>The code is no longer valid, and nothing joined with it.</span>
            ) : (
              <Waiting>{`Waiting for the computer${left ? ` · ${left}` : ""}`}</Waiting>
            )}
            {joined && !over && !code?.name && (
              // Without a name to look for, the first new node was taken for it.
              <Button
                data-command="node.manage"
                data-control="node-wait-on"
                variant="ghost"
                onClick={() => {
                  setWaited((w) => w && { ...w, before: new Set([...w.before, joined]) });
                  setJoined(null);
                  setNow(Date.now());
                }}
              >
                Not this one
              </Button>
            )}
          </div>
        </>
      )}
    </PageShell>
  );
}

// ---- what is asked first -------------------------------------------------------------

function NodeDialog({ k, node: id, shown, p, data, bots, writes, go, onClose }: Shared & Asked & { onClose: () => void }) {
  const toast = useToast();
  const uid = useId();
  const now = useNode(p.id, id, data.connected);
  const [services, setServices] = useState(false);
  const [force, setForce] = useState(false);
  const [note, setNote] = useState("");
  /** What the server found in the way that was not known here. */
  const [refused, setRefused] = useState<{ only: readonly string[]; work: boolean }>({ only: [], work: false });
  const all = useView({ kind: "services.list" });
  const d = now.detail;
  const n = data.nodes.find((x) => x.name === id);
  const title = data.title(id);
  const right: NodeRight = k;
  const here = d ? botsOn(d, [...bots.bots, ...bots.archived]) : { only: [], also: [] };
  const on = { only: [...new Set([...here.only, ...refused.only])], also: here.also.filter((b) => !refused.only.includes(b)) };
  const held = d ? removeHeld(d, on.only) !== null || refused.work : false;
  const timed = (all?.services ?? []).filter((s) => s.kind === "cron").map((s) => s.name);
  const lasting = d?.services.filter((s) => !timed.includes(s)) ?? [];
  const says = !d ? null : k === "drain" ? drainNodeAsk(title, d, services, timed) : k === "fix" ? fixRunsAsk(title, d) : removeAsk(title, d, on, held && force, refused.work);
  // What it stops is known, and current, before it can be pressed.
  const known = !!says && data.connected && (k !== "remove" || (!bots.loading && !bots.error)) && (k !== "drain" || !d?.services.length || all?.status === "ready");
  const reason = k === "fix" || (k === "remove" && held && force);
  // The server refuses to fix a node that is there.
  const back = k === "fix" && n?.connected === true;
  return (
    <AlertDialog
      data-command="node.manage"
      open={shown}
      onOpenChange={(o) => !o && onClose()}
      title={says?.title ?? title}
      description={writes.offline ? "The server is offline. Nothing is sent, now or later." : back ? `${title} is connected again. Its runs are not stuck.` : now.error ? `${title} could not be read, so what this would stop is not known. Try again in a moment.` : (says?.description ?? "Loading…")}
      confirmLabel={says?.confirm ?? "…"}
      danger={k !== "drain"}
      confirmDisabled={!writes.can(right) || !known || back || (reason && !note.trim()) || (k === "remove" && held && !force)}
      onConfirm={async () => {
        if (k === "drain") {
          await writes.send({ type: "drainNode", node: id, stopServices: services });
          toast.success(`${title} is draining`, undefined, aboutNode(id));
        } else if (k === "fix") {
          await writes.send({ type: "reconcileNode", node: id, note: note.trim() });
          toast.success(`${title} holds no run any more`, undefined, aboutNode(id));
        } else {
          try {
            await writes.send({ type: "removeNode", node: id, force: held && force, ...(reason ? { note: note.trim() } : {}) });
          } catch (e) {
            if (e instanceof Refusal) setRefused((was) => heldBy(e.said) ?? was);
            throw e;
          }
          toast.success(`${title} is removed`, undefined, aboutNode(id));
          go(LIST);
        }
      }}
    >
      {k === "drain" && lasting.length > 0 && (
        <label className={styles.toggle}>
          <input data-command="node.manage" type="checkbox" checked={services} onChange={(e) => setServices(e.target.checked)} />
          <span>Also stop its services</span>
        </label>
      )}
      {k === "remove" && held && (
        <label className={styles.toggle}>
          <input data-command="node.manage" type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
          <span>Remove it anyway</span>
        </label>
      )}
      {reason && (
        <label className={node.reason} htmlFor={`${uid}-why`}>
          <span>Reason</span>
          <Input data-command="node.manage" id={`${uid}-why`} className={styles.input} value={note} autoComplete="off" placeholder={k === "fix" ? "The computer broke" : "It is gone for good"} onChange={(e) => setNote(e.target.value)} />
        </label>
      )}
    </AlertDialog>
  );
}
