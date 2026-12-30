/**
 * Settings → Runtimes: every runtime of the profile's server, what is broken
 * on top with the one button that fixes it, the rest in its menu. A runtime's
 * details, its login, adding one and moving its bots are pages of the same
 * pane with a way back.
 *
 * Actions apply at once on the server and nothing is queued: without the
 * connection the last data stays, with its age, and every action is off. A
 * refusal for lack of permission turns them off with the reason; one the
 * server does not know is not shown again. Removing asks first, by name what
 * stops; moving bots says it on its page, before the button.
 */
import { actionIcons, headerIcons, type Icon } from "@axe-os/tokens";
import { display, modelBars, nameList, displayNameProblem, lastError, methodLabel, quotaBar, removeRuntimeEffect, runtimeUses, shortFingerprint, type QuotaBar } from "@axe-os/client-core/runtimes";
import { ago } from "@axe-os/client-core";
import { noRoute, type HubAction } from "@axe-os/data-hub";
import { ActionMenu, Alert, AlertDialog, Button, DialogClose, IconShapes, Input, Panel, PanelHead, Select, useToast, type ActionItem } from "@axe-os/ui";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { runtimeReady, type RuntimeReport } from "../../shared/api-types";
import type { Result } from "../../shared/ipc";
import type { RuntimesPage } from "../../shared/settings-sections";
import { useAxe } from "../api";
import { useHubBots, useHubTouch } from "../hub-client";
import { menuOf, rowsOf, useRuntimes, when, type Fix, type RuntimeNode, type RuntimeRow, type RuntimesData } from "../runtimes-data";
import { INITIAL, useConnection } from "../use-connection";
import { RuntimeLogin, useRuntimeLogin, Waiting, type LoginHow } from "./runtime-login";
import { Row } from "./settings-parts";
import own from "./runtimes-settings.module.css";
import styles from "./settings-dialog.module.css";

const LIST: RuntimesPage = { k: "list" };
const DENIED = "The key this app signed in with may look at runtimes, not change them.";
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the pages share: whether writes are on, and the one way to make them. */
type Writes = {
  /** No connection, or no permission: every action is off. */
  off: boolean;
  /** Actions the server turned out not to know. */
  gone: ReadonlySet<string>;
  busy: (id: string) => boolean;
  /** Runs `action`; `said`: what a success tells. Whether it went through. */
  run: (id: string, action: HubAction, said: (value: unknown) => string) => Promise<boolean>;
  refuse: (r: { status: number; error: string }, type: string) => void;
  /** The key may change runtimes, not bots. */
  noBots: boolean;
};

function useWrites(offline: boolean): Writes & { denied: boolean } {
  const api = useAxe();
  const toast = useToast();
  const [denied, setDenied] = useState(false);
  const [noBots, setNoBots] = useState(false);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const refuse = useCallback(
    (r: { status: number; error: string }, type: string) => {
      if (r.status === 403) (type === "editBot" ? setNoBots : setDenied)(true);
      else if (r.status === 501 || noRoute(r)) {
        setGone((g) => new Set(g).add(type));
        toast.error("This server is too old for that", "Update it to use it here.");
      } else toast.error("That did not work", r.error);
    },
    [toast],
  );
  const run: Writes["run"] = async (id, action, said) => {
    if (offline || denied || pending.has(id)) return false;
    setPending((p) => new Set(p).add(id));
    try {
      const r = (await api.hubAction(action)) as Result<unknown>;
      if (r.ok) toast.success(said(r.value));
      else refuse(r, action.type);
      return r.ok;
    } finally {
      setPending((p) => {
        const next = new Set(p);
        next.delete(id);
        return next;
      });
    }
  };
  return { off: offline || denied, denied, noBots, gone, busy: (id) => pending.has(id), run, refuse };
}

const on = (node: RuntimeNode) => (node.name ? { node: node.name } : {});
const at = (row: RuntimeRow) => ({ name: row.r.name, node: row.node.name });
/** The words of a machine without a name. */
const place = (node: RuntimeNode | undefined) => node?.title || "its node";
const FIX: Record<Exclude<Fix, "switch">, string> = { login: "Log in", install: "Install", check: "Check", retry: "Retry" };
const ACTION: Record<Exclude<Fix, "switch" | "login">, HubAction["type"]> = { install: "installRuntime", check: "checkRuntime", retry: "retryRuntime" };

export function RuntimesPane({ profile, active, idle, target, onShown, onLogin }: { profile: string; active: boolean; /** What a profile not in use shows instead. */ idle: ReactNode; target?: { page?: RuntimesPage }; /** `target` was taken: it opens no page again. */ onShown?: (target: { page?: RuntimesPage }) => void; /** A login, or a switch of bots, is under way here: leaving would cut it short. */ onLogin?: (open: boolean) => void }) {
  const api = useAxe();
  const toast = useToast();
  const conn = useConnection();
  const connected = conn.status === "connected";
  const data = useRuntimes(profile, connected, active);
  const writes = useWrites(!connected);
  const [page, setPage] = useState<RuntimesPage>(target?.page ?? LIST);
  const [shown, setShown] = useState(target);
  if (target !== shown) {
    setShown(target);
    if (target?.page) setPage(target.page);
  }
  useEffect(() => {
    if (target) onShown?.(target);
  }, [target, onShown]);
  const [removing, setRemoving] = useState<RuntimeRow | null>(null);
  const [adding, setAdding] = useState(false);
  // Another profile is in use now: nothing asked for on this one goes to it.
  if (!active && (page.k !== "list" || removing || adding)) {
    setPage(LIST);
    setRemoving(null);
    setAdding(false);
  }
  const [switching, setSwitching] = useState(false);
  const login = active && (page.k === "login" || (page.k === "add" && adding) || (page.k === "switch" && switching));
  useEffect(() => {
    onLogin?.(login);
    return () => onLogin?.(false);
  }, [login, onLogin]);
  const bots = useHubBots(active).data;
  const rows = rowsOf(data.nodes, bots);
  const find = (p: { name: string; node: string }) => rows.find((x) => x.r.name === p.name && x.node.name === p.node);
  const back = () => {
    setAdding(false);
    setPage(LIST);
  };

  // A page that replaces another one takes the focus to its title.
  const pane = useRef<HTMLDivElement>(null);
  const place_ = `${page.k} ${"name" in page ? page.name : ""}`;
  const first = useRef(place_);
  useEffect(() => {
    if (first.current === place_) return;
    first.current = place_;
    pane.current?.querySelector<HTMLElement>("h2")?.focus();
  }, [place_]);

  const act = (row: RuntimeRow, type: "installRuntime" | "checkRuntime" | "retryRuntime" | "upgradeRuntime" | "cancelAddRuntime") => {
    const { r, node, title } = row;
    const action: HubAction = type === "installRuntime" ? { type, harness: r.harness, ...on(node) } : { type, name: r.name, ...on(node) };
    const said = {
      installRuntime: `Installing on ${place(node)}`,
      checkRuntime: `Checking ${title}. A problem shows up here.`,
      retryRuntime: `${title} is in use again`,
      upgradeRuntime: `Upgrading on ${place(node)}. Running work goes on.`,
      cancelAddRuntime: `${title} was not added`,
    }[type];
    return writes.run(`${type} ${row.id}`, action, () => said);
  };
  const go: RowActions = { act, open: setPage, remove: setRemoving };

  const row = "name" in page ? find(page) : undefined;
  let body: ReactNode;
  if (!active) body = <Page title="Runtimes" sub="The tools and logins your bots think with">{idle}</Page>;
  else if (page.k === "add") body = <AddPage onGoing={setAdding} data={data} writes={writes} onBack={back} connected={connected} />;
  else if (page.k === "login") body = <LoginGate key={`${page.node}/${page.name}`} name={page.name} node={page.node} data={data} row={row} writes={writes} known={conn !== INITIAL} connected={connected} onBack={back} />;
  else if (page.k === "switch") body = <SwitchPage key={`${page.node}/${page.name}`} onGoing={setSwitching} data={data} node={page.node} row={row} rows={rows} writes={writes} onBack={back} onAdd={() => setPage({ k: "add" })} />;
  else if (page.k === "detail") body = <DetailPage key={`${page.node}/${page.name}`} node={page.node} row={row} data={data} rename={page.rename} writes={writes} go={go} onBack={back} />;
  else
    body = (
      <Page
        title="Runtimes"
        sub="The tools and logins your bots think with"
        actions={
          !writes.gone.has("addRuntime") && !writes.gone.has("loginRuntime") && <Button data-command="runtime.view" data-control="runtime-add" disabled={writes.off} onClick={() => setPage({ k: "add" })}>
            + Add runtime
          </Button>
        }
        foot={<span className={styles.hint}>Changes apply at once, on the server</span>}
      >
        <State data={data} denied={writes.denied} noBots={writes.noBots} connected={connected} />
        <List data={data} rows={rows} writes={writes} go={go} />
      </Page>
    );
  return (
    <div ref={pane} className={own.pane} data-page={page.k} data-testid="runtimes">
      {body}
      <AlertDialog
        data-command="runtime.manage"
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove ${removing?.title ?? ""}?`}
        description={removing ? removeText(find(at(removing))) : ""}
        confirmLabel="Remove"
        confirmDisabled={!active || writes.off || !removing || (find(at(removing))?.r.in_use ?? 1) > 0}
        onConfirm={async () => {
          const it = removing!;
          // A refusal stays in the dialog, beside what was asked.
          const r = await api.hubAction({ type: "removeRuntime", name: it.r.name, ...on(it.node) });
          if (!r.ok) {
            const old = r.status === 501 || noRoute(r);
            if (r.status === 403 || old) writes.refuse(r, "removeRuntime");
            throw new Error(r.status === 403 ? DENIED : old ? "This server is too old for that." : r.error);
          }
          // The node says what became of its login.
          const note = (r.value as { note?: string } | undefined)?.note;
          toast.success(`${it.title} was removed`, note ? `${note[0].toUpperCase()}${note.slice(1)}.` : undefined);
          back();
        }}
      />
    </div>
  );
}

/** `4m ago`, `just now`: an age in seconds. */
const aged = (seconds: number) => {
  const t = ago(new Date(0).toISOString(), Math.max(0, seconds) * 1000);
  return t === "now" ? "just now" : `${t} ago`;
};

/** What stops, by name; with work running on it, that it has to end first. */
function removeText(row: RuntimeRow | undefined): string {
  if (!row) return "It is not there any more.";
  if (row.r.in_use > 0) return `${count(row.r.in_use, "run")} on it ${row.r.in_use === 1 ? "is" : "are"} still going. It can be removed when ${row.r.in_use === 1 ? "that is" : "they are"} done.`;
  return removeRuntimeEffect(row.r, place(row.node));
}

// ---- the parts of a page -----------------------------------------------------

function Page({ title, sub, onBack, leaves, actions, foot, children }: { title: string; sub: string; /** Going back ends a login or a switch: only the owner does. */ leaves?: boolean; onBack?: () => void; actions?: ReactNode; foot?: ReactNode; children: ReactNode }) {
  const toList = (
    <>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <IconShapes icon={headerIcons.back} />
      </svg>
      Runtimes
    </>
  );
  return (
    <>
      <header className={styles.paneHead}>
        <div className={styles.paneTitle}>
          {onBack &&
            (leaves ? (
              <button type="button" data-command="runtime.manage" data-control="runtime-back" className={own.back} onClick={onBack}>
                {toList}
              </button>
            ) : (
              <button type="button" data-command="runtime.view" data-control="runtime-back" className={own.back} onClick={onBack}>
                {toList}
              </button>
            ))}
          <h2 tabIndex={-1} className={own.title}>
            {title}
          </h2>
          <span className={styles.scope}>{sub}</span>
        </div>
        <div className={styles.paneActions}>
          {actions}
          <DialogClose />
        </div>
      </header>
      <div className={styles.scroll}>{children}</div>
      <footer className={styles.footer}>{foot}</footer>
    </>
  );
}

/** Why the actions are off, with the age of what is shown. */
function State({ data, denied, noBots, connected }: { data: RuntimesData; denied: boolean; noBots: boolean; connected: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (connected) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [connected]);
  if (!connected) {
    const age = data.since === null ? null : aged((now - data.since) / 1000);
    return (
      <div className={styles.idle} role="status" data-testid="runtimes-offline">
        <span>{age ? `Offline · last updated ${age}` : "Offline"}</span>
      </div>
    );
  }
  if (denied)
    return (
      <div className={styles.idle} role="status" data-testid="runtimes-denied">
        <span>{DENIED}</span>
      </div>
    );
  if (noBots)
    return (
      <div className={styles.idle} role="status" data-testid="runtimes-denied">
        <span>This key may not switch bots.</span>
      </div>
    );
  return null;
}

/** Instead of a runtime that is not on hand: whether it is gone, or its node has not told yet. */
function Missing({ data, node: name }: { data: RuntimesData; node: string }) {
  const node = data.nodes.find((n) => n.name === name);
  if (!node && data.error) return <Alert>{`The nodes could not be read: ${data.error}`}</Alert>;
  if (node?.view || (data.settled && !node)) return <p className={styles.hint}>This runtime is not there any more.</p>;
  if (data.since !== null) return <p className={styles.hint}>The server is offline.</p>;
  if (node && !node.online) return <p className={styles.hint}>{place(node)} is offline.</p>;
  if (node?.error) return <Alert>{`${place(node)} could not be read: ${node.error}`}</Alert>;
  return <Waiting>Loading…</Waiting>;
}

function Bar({ bar }: { bar: QuotaBar }) {
  const share = bar.meter.share;
  return (
    <span className={own.quota} title={bar.note ?? undefined}>
      <span className={own.quotaText}>
        {bar.window} {bar.meter.text}
      </span>
      {share !== null && (
        <svg className={own.meter} viewBox="0 0 100 4" preserveAspectRatio="none" data-over={bar.meter.over || undefined} aria-hidden="true">
          <rect width="100" height="4" className={own.track} />
          <rect width={share * 100} height="4" fill="currentcolor" />
        </svg>
      )}
    </span>
  );
}

type RowActions = {
  act: (row: RuntimeRow, type: "installRuntime" | "checkRuntime" | "retryRuntime" | "upgradeRuntime" | "cancelAddRuntime") => Promise<boolean>;
  open: (page: RuntimesPage) => void;
  remove: (row: RuntimeRow) => void;
};

/** The one button that gets it to work again. */
function FixButton({ row, writes, go }: { row: RuntimeRow; writes: Writes; go: RowActions }) {
  const { fix } = row;
  if (!fix || row.group === "offline" || row.node.view?.managed === false) return null;
  if (fix === "switch") {
    if (writes.gone.has("editBot")) return null;
    return (
      <Button data-command="runtime.view" data-control="runtime-switch" disabled={writes.off || writes.noBots} onClick={() => go.open({ k: "switch", ...at(row) })}>
        Switch {count(runtimeUses(row.r).primary.length, "bot")}…
      </Button>
    );
  }
  if (fix === "login") {
    if (writes.gone.has("loginRuntime") || row.r.logins.length + row.r.login_providers.length === 0) return null;
    return (
      <Button data-command="runtime.manage" data-control="runtime-login" variant="primary" aria-label={`Log in ${row.title}`} disabled={writes.off} onClick={() => go.open({ k: "login", ...at(row) })}>
        {FIX.login}
      </Button>
    );
  }
  const type = ACTION[fix] as "installRuntime" | "checkRuntime" | "retryRuntime";
  if (writes.gone.has(type)) return null;
  return (
    <Button data-command="runtime.manage" data-control="runtime-fix" aria-label={`${FIX[fix]} ${row.title}`} disabled={writes.off} busy={writes.busy(`${type} ${row.id}`)} onClick={() => void go.act(row, type)}>
      {FIX[fix]}
    </Button>
  );
}

const icons = {
  details: [["circle", { cx: 8, cy: 8, r: 5.5 }], ["path", { d: "M8 7.5v3.25M8 5.25h.01" }]],
  retry: [["path", { d: "M13 8a5 5 0 1 1-1.5-3.55M13 2.5V5h-2.5" }]],
  check: actionIcons.check,
  login: [["path", { d: "M9.5 3h3v10h-3M2.5 8h7M7 5.5 9.5 8 7 10.5" }]],
  switch: [["path", { d: "M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13" }]],
  upgrade: [["path", { d: "M8 13V3M4 7l4-4 4 4" }]],
  rename: actionIcons.rename,
  cancel: headerIcons.close,
  remove: actionIcons.archive,
} as const satisfies Record<string, Icon>;
/** An item with its picture. */
const pic = (icon: Icon, text: string) => (
  <span className={own.item}>
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <IconShapes icon={icon} />
    </svg>
    {text}
  </span>
);

function Menu({ row, writes, go }: { row: RuntimeRow; writes: Writes; go: RowActions }) {
  const can = menuOf(row);
  const has = (type: string) => !writes.gone.has(type);
  const disabled = writes.off || row.group === "offline";
  const top: ActionItem[] = [{ label: pic(icons.details, "Details"), onSelect: () => go.open({ k: "detail", ...at(row) }) }];
  if (can.retry && has("retryRuntime")) top.push({ label: pic(icons.retry, "Retry now"), disabled, onSelect: () => void go.act(row, "retryRuntime") });
  if (can.check && has("checkRuntime")) top.push({ label: pic(icons.check, "Check"), disabled, onSelect: () => void go.act(row, "checkRuntime") });
  if (can.login && has("loginRuntime")) top.push({ label: pic(icons.login, "Log in again…"), disabled, onSelect: () => go.open({ k: "login", ...at(row) }) });
  if (can.switch && has("editBot")) top.push({ label: pic(icons.switch, "Switch bots…"), disabled: disabled || writes.noBots, onSelect: () => go.open({ k: "switch", ...at(row) }) });
  if (can.upgrade && has("upgradeRuntime")) top.push({ label: pic(icons.upgrade, "Upgrade"), disabled, onSelect: () => void go.act(row, "upgradeRuntime") });
  const last: ActionItem[] = [];
  if (can.rename && has("nameRuntime")) last.push({ label: pic(icons.rename, "Rename…"), disabled, onSelect: () => go.open({ k: "detail", ...at(row), rename: true }) });
  if (can.cancel && has("cancelAddRuntime")) last.push({ label: pic(icons.cancel, "Cancel add"), disabled, onSelect: () => void go.act(row, "cancelAddRuntime") });
  if (can.remove && has("removeRuntime")) last.push({ label: pic(icons.remove, "Remove…"), danger: true, disabled, onSelect: () => go.remove(row) });
  return <ActionMenu data-command="runtime.manage" label={`Actions for ${row.title}`} items={last.length > 0 ? [...top, "separator", ...last] : top} />;
}

// ---- the list ----------------------------------------------------------------

const GROUPS = [
  ["fix", "To fix"],
  ["working", "Working"],
  ["off", "Turned off"],
  ["offline", "On nodes that are offline"],
] as const;

function List({ data, rows, writes, go }: { data: RuntimesData; rows: RuntimeRow[]; writes: Writes; go: RowActions }) {
  const failed = data.nodes.filter((n) => n.error && !n.view);
  if (data.loading) return <Waiting testId="runtimes">Loading…</Waiting>;
  return (
    <>
      {data.error && rows.length === 0 && <Alert>{data.error}</Alert>}
      {failed.map((n) => (
        <Alert key={n.name}>{`${place(n)} did not answer: ${n.error}`}</Alert>
      ))}
      {rows.length === 0 && failed.length === 0 && !data.error && (
        <p className={styles.hint} data-testid="runtimes-none">
          {data.since !== null || writes.off ? "Nothing to show." : "No runtime yet. Add one so your bots can work."}
        </p>
      )}
      {GROUPS.map(([group, label]) => {
        const here = rows.filter((r) => r.group === group);
        return (
          here.length > 0 && (
            <section key={group} className={own.group} aria-label={label}>
              <h3 className={own.groupHead}>{label}</h3>
              <ul className={own.card}>
                {here.map((row) => (
                  <Line key={row.id} row={row} writes={writes} go={go} many={data.nodes.length > 1 || !!row.node.title} />
                ))}
              </ul>
            </section>
          )
        );
      })}
    </>
  );
}

function Line({ row, writes, go, many }: { row: RuntimeRow; writes: Writes; go: RowActions; many: boolean }) {
  const { r, node, problem } = row;
  const age = node.view?.report_age_seconds;
  const facts = [...(many ? [node.title] : []), ...(problem ? [problem] : []), ...row.facts, ...(row.group === "offline" && age !== undefined ? [`last report ${aged(age)}`] : [])].filter(Boolean);
  const bar = row.group === "working" ? quotaBar(r, when) : null;
  const tone = row.group === "offline" || row.group === "off" ? "idle" : !problem ? "ok" : row.fix === "login" || r.state === "degraded" || r.healthy === false && r.state === "ok" ? "failed" : "warn";
  return (
    <li className={own.line} data-runtime={r.name} data-group={row.group}>
      <span className={own.dot} data-tone={tone} aria-hidden="true" />
      <button type="button" data-command="runtime.view" data-control="runtime-open" className={own.open} onClick={() => go.open({ k: "detail", ...at(row) })}>
        <span className={own.name}>{row.title}</span>
        <span className={own.facts}>{facts.join(" · ")}</span>
      </button>
      {bar && <Bar bar={bar} />}
      <FixButton row={row} writes={writes} go={go} />
      <Menu row={row} writes={writes} go={go} />
    </li>
  );
}

// ---- a runtime's details -----------------------------------------------------

function DetailPage({ row, node: nodeName, data, rename, writes, go, onBack }: { row: RuntimeRow | undefined; node: string; data: RuntimesData; rename?: true; writes: Writes & { denied: boolean }; go: RowActions; onBack: () => void }) {
  if (!row)
    return (
      <Page title="Runtime" sub="" onBack={onBack}>
        <Missing data={data} node={nodeName} />
      </Page>
    );
  const { r, node, problem } = row;
  const uses = runtimeUses(r);
  const tool = node.view?.harnesses.find((h) => h.harness === r.harness)?.display ?? r.harness;
  const cli = node.view?.clis[r.harness];
  const main = quotaBar(r, when);
  const bars = [...(main ? [main] : []), ...(modelBars(r, when) ?? [])];
  const error = row.failed ? `${row.failed.message || "No reason was given"} (${when(row.failed.at)})` : lastError(r, when);
  const can = menuOf(row);
  const live = !writes.off && row.group !== "offline";
  return (
    <Page title={row.title} sub={[tool, node.title].filter(Boolean).join(" · ")} onBack={onBack} foot={<span className={styles.hint}>Changes apply at once, on the server</span>}>
      <State data={data} denied={writes.denied} noBots={writes.noBots} connected={data.since === null} />
      <Panel aria-label="State">
        <PanelHead label="State" meta={r.in_use > 0 ? `${count(r.in_use, "run")} live` : undefined} />
        <Row label={row.group === "off" ? "Turned off" : problem ? problem[0].toUpperCase() + problem.slice(1) : "Working"} hint={row.group === "offline" ? `${place(node)} is offline. This is its last report.` : (error ?? undefined)}>
          <FixButton row={row} writes={writes} go={go} />
          {can.check && !writes.gone.has("checkRuntime") && (
            <Button data-command="runtime.manage" data-control="runtime-check" disabled={!live} busy={writes.busy(`checkRuntime ${row.id}`)} onClick={() => void go.act(row, "checkRuntime")}>
              Check
            </Button>
          )}
          {can.login && !writes.gone.has("loginRuntime") && (
            <Button data-command="runtime.manage" data-control="runtime-login" disabled={!live} onClick={() => go.open({ k: "login", ...at(row) })}>
              Log in again
            </Button>
          )}
        </Row>
        {bars.map((b) => (
          <Row key={b.window} label={b.window} hint={b.note ?? undefined}>
            <Bar bar={{ ...b, window: "" }} />
          </Row>
        ))}
      </Panel>
      <Panel aria-label="Used by">
        <PanelHead label="Used by" />
        <Row label="Bots">
          <span className={own.names}>{uses.primary.join(", ") || "None"}</span>
          {can.switch && !writes.gone.has("editBot") && row.fix !== "switch" && (
            <Button data-command="runtime.view" data-control="runtime-switch" disabled={!live || writes.noBots} onClick={() => go.open({ k: "switch", ...at(row) })}>
              Switch bots…
            </Button>
          )}
        </Row>
        {uses.backup.length > 0 && (
          <Row label="Backup of">
            <span className={own.names}>{uses.backup.join(", ")}</span>
          </Row>
        )}
        {uses.fallback.length > 0 && (
          <Row label="Fallback of">
            <span className={own.names}>{uses.fallback.join(", ")}</span>
          </Row>
        )}
        <Row label="Tasks">
          <span>{uses.tasks ? "May run on it" : "Not on it"}</span>
        </Row>
      </Panel>
      <Panel aria-label="About">
        <PanelHead label="About" />
        {can.rename && !writes.gone.has("nameRuntime") && <NameRow key={r.display_name ?? ""} row={row} focus={rename} writes={writes} live={live} />}
        <Row label="ID">
          <code>{r.name}</code>
        </Row>
        <Row label="Version" hint={cli?.error ? `The last install failed: ${cli.error}` : can.upgrade ? `For every ${tool} runtime on ${place(node)}` : undefined}>
          <span>{cli?.state === "installing" ? `Installing${cli.percent !== undefined ? ` ${cli.percent}%` : ""}` : (cli?.version ?? "Not known")}</span>
          {can.upgrade && !writes.gone.has("upgradeRuntime") && (
            <Button data-command="runtime.manage" data-control="runtime-upgrade" disabled={!live || cli?.state === "installing"} busy={writes.busy(`upgradeRuntime ${row.id}`)} onClick={() => void go.act(row, "upgradeRuntime")}>
              Upgrade
            </Button>
          )}
        </Row>
        {node.view?.key && (
          <Row label="Node key" hint="Logins are locked to it before they leave this Mac.">
            <code title={node.view.key.fingerprint}>{shortFingerprint(node.view.key.fingerprint)}</code>
          </Row>
        )}
      </Panel>
      {(can.remove || can.cancel) && (
        <Panel aria-label="Danger zone">
          <PanelHead label="Danger zone" />
          {can.cancel ? (
            <Row label="Cancel add" hint="It has no login yet, so nothing is lost.">
              <Button data-command="runtime.manage" data-control="runtime-cancel" disabled={!live || writes.gone.has("cancelAddRuntime")} busy={writes.busy(`cancelAddRuntime ${row.id}`)} onClick={() => void go.act(row, "cancelAddRuntime").then((ok) => ok && onBack())}>
                Cancel add
              </Button>
            </Row>
          ) : (
            !writes.gone.has("removeRuntime") && (
              <Row label="Remove this runtime" hint={r.default_login ? "Deletes the keys stored for it. Asks first." : "Deletes its login. Asks first."}>
                <Button data-command="runtime.manage" data-control="runtime-remove" className={styles.dangerAction} disabled={!live} onClick={() => go.remove(row)}>
                  Remove…
                </Button>
              </Row>
            )
          )}
        </Panel>
      )}
    </Page>
  );
}

function NameRow({ row, focus, writes, live }: { row: RuntimeRow; focus?: true; writes: Writes; live: boolean }) {
  const saved = row.r.display_name ?? "";
  const [name, setName] = useState(saved);
  const input = useRef<HTMLInputElement>(null);
  const problem = displayNameProblem(name);
  const id = `nameRuntime ${row.id}`;
  useEffect(() => {
    // After the page has taken the focus to its title.
    if (!focus) return;
    const t = setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    });
    return () => clearTimeout(t);
  }, [focus]);
  const save = () => {
    if (problem || name.trim() === saved || !live) return;
    void writes.run(id, { type: "nameRuntime", name: row.r.name, displayName: name.trim(), ...on(row.node) }, () => (name.trim() ? "Renamed" : "Back to its own name"));
  };
  return (
    <Row label="Name" hint={problem ?? "Only how it is shown. Empty: its own name."}>
      <form
        data-command="runtime.manage"
        className={own.rename}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Input data-command="runtime.manage" ref={input} className={styles.input} aria-label="Name" value={name} placeholder={row.title} disabled={!live} aria-invalid={problem ? true : undefined} onChange={(e) => setName(e.target.value)} />
        <Button data-control="runtime-rename" type="submit" disabled={!live || !!problem || name.trim() === saved} busy={writes.busy(id)}>
          Save
        </Button>
      </form>
    </Row>
  );
}

// ---- adding one, and logging in ----------------------------------------------

function AddPage({ data, writes, connected, onBack, onGoing }: { onGoing: (going: boolean) => void; data: RuntimesData; writes: Writes; connected: boolean; onBack: () => void }) {
  const nodes = data.nodes.filter((n) => n.online && n.view && n.view.managed !== false);
  const [picked, setPicked] = useState<string | null>(null);
  const [harness, setHarness] = useState<string | null>(null);
  /** What was pressed: a node that comes or goes meanwhile changes nothing. */
  const [going, setGoing] = useState<{ harness: string; node: RuntimeNode } | null>(null);
  const node = nodes.find((n) => n.name === picked) ?? nodes[0];
  const kinds = node?.view?.harnesses ?? [];
  const kind = kinds.find((h) => h.harness === harness) ?? kinds[0];
  if (going) return <LoginPage harness={going.harness} node={data.nodes.find((n) => n.name === going.node.name && n.view) ?? { ...going.node, online: false }} writes={writes} connected={connected} onBack={onBack} />;
  const missing = !!kind && !!node?.view?.not_installed.includes(kind.harness);
  return (
    <Page
      title="Add runtime"
      sub="A tool on one of your nodes, with a login of its own"
      onBack={onBack}
      foot={
        <Button data-command="runtime.manage" data-control="runtime-add-go" variant="primary" disabled={writes.off || !kind} onClick={() => {
            if (!node) return;
            setGoing({ harness: kind.harness, node });
            onGoing(true);
          }}>
          {missing ? "Install and log in" : "Add and log in"}
        </Button>
      }
    >
      <State data={data} denied={writes.off && connected} noBots={false} connected={connected} />
      {!node ? (
        data.loading ? (
          <Waiting>Loading…</Waiting>
        ) : (
          <p className={styles.hint}>No node is connected that can take a runtime.</p>
        )
      ) : (
        <Panel aria-label="New runtime">
          <Row label="Tool" hint={missing ? `${kind.display} is not on ${place(node)} yet. It is installed first.` : undefined}>
            <Select data-command="runtime.manage" ariaLabel="Tool" value={kind?.harness ?? ""} options={kinds.map((h) => ({ value: h.harness, label: h.display }))} onChange={setHarness} />
          </Row>
          <Row label="Node">{nodes.length > 1 ? <Select data-command="runtime.manage" ariaLabel="Node" value={node.name} options={nodes.map((n) => ({ value: n.name, label: n.title || n.name }))} onChange={setPicked} /> : <span>{place(node)}</span>}</Row>
        </Panel>
      )}
    </Page>
  );
}

/** A way in: a method of its own, or a key of another provider. */
type Way = "device" | "token" | "api_key" | "provider";
function waysOf(r: RuntimeReport): Way[] {
  const own = r.logins.map((m) => m.method).filter((m): m is Way => m === "device" || m === "token" || m === "api_key");
  return [...own, ...(r.login_providers.length > 0 ? (["provider"] as const) : [])];
}
const howOf = (w: Way): LoginHow => ({ method: w === "provider" ? "api_key" : w });

/** The login of a runtime that is there already. It opens once its node has
 * said how the runtime is: what counts as done depends on that. */
function LoginGate({ name, node, data, row, writes, known, connected, onBack }: { name: string; node: string; data: RuntimesData; row: RuntimeRow | undefined; writes: Writes; /** Whether the server is reached is known. */ known: boolean; connected: boolean; onBack: () => void }) {
  const at = data.nodes.find((n) => n.name === node);
  const [ready, setReady] = useState(false);
  /** The press came while it could not start: it takes another one. */
  const [paused, setPaused] = useState(false);
  if (known && !paused && !ready && (!connected || at?.online === false)) setPaused(true);
  if (known && row && !ready) setReady(true);
  if (!ready)
    return (
      <Page title="Log in" sub="" onBack={onBack} leaves>
        <Missing data={data} node={node} />
      </Page>
    );
  return <LoginPage harness={row?.r.harness ?? ""} name={name} node={at} row={row} paused={paused} writes={writes} connected={connected} onBack={onBack} />;
}

/** `name`: the runtime to log in; without one, it is added first. */
function LoginPage({ harness, name: given, node, row, paused = false, writes, connected, onBack }: { paused?: boolean; harness: string; name?: string; node: RuntimeNode | undefined; row?: RuntimeRow; writes: Writes; connected: boolean; onBack: () => void }) {
  const [name, setName] = useState(given);
  /** Made for this login: a first one that fails takes the runtime with it, and a new try adds it again. */
  const [mine] = useState(() => (row ? row.r.pending : !given));
  const [first] = useState(harness);
  const [way, setWay] = useState<Way | null>(null);
  const [round, setRound] = useState(0);
  const toast = useToast();
  const touch = useHubTouch();
  const r = row?.r ?? node?.view?.runtimes.find((x) => x.name === name);
  // It worked when the page opened: only a failure of the new login shows.
  const [again] = useState(() => !!row && !row.r.pending && row.r.state !== "needs_login");
  const kind = r?.harness ?? first;
  const tool = node?.view?.harnesses.find((h) => h.harness === kind)?.display ?? kind;
  const title = r ? (row?.title ?? r.display_name ?? display(r.name)) : given && !mine ? display(given) : tool;
  const ways = r ? waysOf(r) : [];
  const now = way ?? ways[0] ?? null;
  const done = (id: string) => {
    toast.success(`${display(id)} is logged in`);
    touch("runtimes", { force: true });
    onBack();
  };
  const cancel = async () => {
    if (!name) return onBack();
    if (await writes.run(`cancelAddRuntime ${name}`, { type: "cancelAddRuntime", name, ...(node?.name ? { node: node.name } : {}) }, () => `${title} was not added`)) onBack();
  };
  const label = (w: Way) => {
    if (w === "device") return "Sign in with your browser instead";
    if (w === "provider") return ways.length > 1 ? "Use another provider's key" : "Use a provider's key";
    const m = r?.logins.find((x) => x.method === w);
    return w === "token" ? `${m ? methodLabel(m) : "Paste token"} instead` : "Use an API key instead";
  };
  const pending = !!r?.pending;
  const away = !connected || node?.online === false;
  /** Pressed with a connection. One that was lost before the login began needs another press. */
  const [on_, setOn] = useState(!away && !paused);
  return (
    <Page
      title={`Log in ${title}`}
      sub={place(node)}
      onBack={onBack}
      leaves
      foot={
        <div className={own.foot}>
          <div className={own.ways}>
            {ways
              .filter((w) => w !== now)
              .map((w) => (
                <Button key={w} data-command="runtime.manage" data-control="runtime-login-way" variant="link" disabled={writes.off} onClick={() => setWay(w)}>
                  {label(w)}
                </Button>
              ))}
          </div>
          {pending && !writes.gone.has("cancelAddRuntime") && (
            <Button data-command="runtime.manage" data-control="runtime-cancel" variant="ghost" disabled={writes.off} busy={writes.busy(`cancelAddRuntime ${name}`)} onClick={() => void cancel()}>
              Cancel add
            </Button>
          )}
        </div>
      }
    >
      {!connected && (
        <div className={styles.idle} role="status">
          <span>Offline</span>
        </div>
      )}
      {!mine && !r ? (
        <p className={styles.hint}>{node?.view ? "This runtime is not there any more." : "Loading…"}</p>
      ) : !on_ ? (
        <div className={own.paused}>
          <p className={styles.hint}>{away ? `The login can start when ${connected ? place(node) : "the server"} is back.` : "Connected again."}</p>
          <Button data-command="runtime.manage" data-control="runtime-login" variant="primary" disabled={away || writes.off} onClick={() => setOn(true)}>
            Continue
          </Button>
        </div>
      ) : (
        <LoginBody
          key={`${way ?? ""} ${round}`}
          harness={kind}
          account={r ? title : tool}
          name={name}
          adds={mine}
          again={again}
          node={node}
          how={now ? howOf(now) : null}
          asksProvider={now === "provider"}
          other={now === "device" ? (ways.includes("api_key") ? "key" : null) : ways.includes("device") ? "browser" : null}
          offline={away}
          onPaused={() => setOn(false)}
          onAdded={setName}
          onReady={done}
          onRefused={writes.refuse}
          onRetry={() => {
            if (!r && mine) setName(undefined);
            setRound((n) => n + 1);
          }}
          onDone={onBack}
        />
      )}
    </Page>
  );
}

function LoginBody(p: {
  harness: string;
  account: string;
  name: string | undefined;
  adds: boolean;
  again: boolean;
  node: RuntimeNode | undefined;
  how: LoginHow | null;
  asksProvider: boolean;
  other: "key" | "browser" | null;
  offline: boolean;
  onAdded: (name: string) => void;
  onReady: (name: string) => void;
  onRefused: Writes["refuse"];
  onPaused: () => void;
  onRetry: () => void;
  onDone: () => void;
}) {
  const l = useRuntimeLogin({
    harness: p.harness,
    account: p.account,
    runtime: p.name,
    adds: p.adds,
    again: p.again,
    view: p.node?.view,
    node: p.node?.name || undefined,
    how: p.how,
    asksProvider: p.asksProvider,
    other: p.other,
    offline: p.offline,
    onAdded: p.onAdded,
    onReady: p.onReady,
    onRefused: p.onRefused,
  });
  const { offline, onPaused } = p;
  const idle = l.phase === "wait" || l.phase === "installing" || l.phase === "added";
  useEffect(() => {
    if (offline && idle) onPaused();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline, idle]);
  return (
    <>
      <RuntimeLogin l={l} where={place(p.node)} onRetry={p.onRetry} onDone={p.onDone} />
      {!l.problem && !l.login?.form && <p className={styles.hint}>The login stays on {place(p.node)}. The server never sees it.</p>}
    </>
  );
}

// ---- moving its bots ---------------------------------------------------------

function SwitchPage({ data, node, row, rows, writes, onBack, onAdd, onGoing }: { data: RuntimesData; node: string; /** Bots are being moved. */ onGoing: (going: boolean) => void; row: RuntimeRow | undefined; rows: RuntimeRow[]; writes: Writes; onBack: () => void; onAdd: () => void }) {
  const api = useAxe();
  const toast = useToast();
  const uid = useId();
  const bots = useHubBots(!!row);
  const [skip, setSkip] = useState<ReadonlySet<string>>(new Set());
  const [to, setTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ bot: string; why: string }[]>([]);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  useEffect(() => {
    onGoing(busy);
    return () => onGoing(false);
  }, [busy, onGoing]);
  if (!row)
    return (
      <Page title="Switch bots" sub="" onBack={onBack}>
        <Missing data={data} node={node} />
      </Page>
    );
  const names = runtimeUses(row.r).primary;
  const live = new Set((bots.data ?? []).filter((b) => b.live_run !== null).map((b) => b.name));
  const others = rows.filter((x) => x.node.name === row.node.name && x.r.name !== row.r.name && x.group === "working" && runtimeReady(x.r));
  // The first one is offered; what is picked never changes by itself.
  if (to === null && others.length > 0) setTo(others[0].r.name);
  const target = others.find((x) => x.r.name === to);
  const chosen = names.filter((b) => !skip.has(b) && !live.has(b));
  const backed = new Set(target ? runtimeUses(target.r).backup : []);
  const unbacked = chosen.filter((b) => backed.has(b));
  const go = async () => {
    if (busy || writes.off || !target || chosen.length === 0) return;
    setBusy(true);
    setFailed([]);
    const not: { bot: string; why: string }[] = [];
    let moved = 0;
    for (const bot of chosen) {
      // Closed, or another server's window by now: the rest stay.
      if (!open.current) break;
      const r = await api.hubAction({ type: "editBot", bot, edit: { agent: target.r.name } });
      if (r.ok) moved++;
      else {
        if (r.status === 403 || r.status === 501 || noRoute(r)) {
          writes.refuse(r, "editBot");
          not.push({ bot, why: r.status === 403 ? "not allowed with this key" : "the server is too old for that" });
          break;
        }
        not.push({ bot, why: r.error });
      }
    }
    api.hubTouch("runtimes", { force: true });
    if (!open.current) {
      // Nobody sees the page any more: what did not move is told here.
      const stay = chosen.length - moved;
      if (stay > 0) toast.error(`${moved} of ${count(chosen.length, "bot")} now on ${target.title}`, `The other ${stay === 1 ? "one stays" : `${stay} stay`} on ${row.title}.`);
      else toast.success(`${count(moved, "bot")} now on ${target.title}`);
      return;
    }
    setBusy(false);
    setFailed(not);
    if (moved > 0) toast.success(`${count(moved, "bot")} now on ${target.title}`);
    if (not.length === 0) onBack();
  };
  return (
    <Page
      title={`Switch bots of ${row.title}`}
      sub={place(row.node)}
      onBack={onBack}
      leaves={busy}
      foot={
        <Button data-command="runtime.manage" data-control="runtime-switch-go" variant="primary" busy={busy} disabled={writes.off || writes.noBots || !target || chosen.length === 0} onClick={() => void go()}>
          {target && chosen.length > 0 ? `Switch ${count(chosen.length, "bot")} to ${target.title}` : "Switch"}
        </Button>
      }
    >
      {failed.map((f) => (
        <Alert key={f.bot}>{`${f.bot} was not switched: ${f.why}`}</Alert>
      ))}
      {others.length === 0 ? (
        <div className={styles.idle}>
          <span>No other runtime works on {place(row.node)}.</span>
          <Button data-command="runtime.view" data-control="runtime-add" variant="ghost" disabled={busy} onClick={onAdd}>
            Add runtime
          </Button>
        </div>
      ) : (
        <>
          <Panel aria-label="Switch to">
            <Row label="Switch to" hint={target ? (quotaBar(target.r, when)?.meter.text ?? "") && `${quotaBar(target.r, when)!.window} ${quotaBar(target.r, when)!.meter.text} used` : undefined}>
              <Select data-command="runtime.manage" ariaLabel="Switch to" value={target?.r.name ?? ""} options={[...(target ? [] : [{ value: "", label: "Choose a runtime" }]), ...others.map((x) => ({ value: x.r.name, label: x.title }))]} onChange={(v) => v && setTo(v)} />
            </Row>
          </Panel>
          <Panel aria-label="Bots">
            <PanelHead label="Bots" />
            {names.map((b, i) => (
              <label key={b} className={own.bot} data-off={live.has(b) || undefined}>
                <input data-command="runtime.manage" type="checkbox" checked={!skip.has(b) && !live.has(b)} disabled={live.has(b) || busy} aria-describedby={live.has(b) ? `${uid}-${i}` : undefined} onChange={(e) => setSkip((s) => new Set(e.target.checked ? [...s].filter((x) => x !== b) : [...s, b]))} />
                <span className={own.botName}>{b}</span>
                {live.has(b) && (
                  <span className={own.facts} id={`${uid}-${i}`}>
                    working now, switch it when it is done
                  </span>
                )}
              </label>
            ))}
            {names.length === 0 && <p className={styles.hint}>No bot runs on it.</p>}
          </Panel>
          {chosen.length > 0 && (
            <p className={own.effect}>
              {nameList(chosen, Infinity)} {chosen.length === 1 ? "starts" : "start"} over with a fresh session, which cannot be undone: what {chosen.length === 1 ? "it has" : "they have"} in mind from this conversation is gone. Notes, chats and history stay.
              {unbacked.length > 0 && target && ` ${target.title} is the backup of ${nameList(unbacked, Infinity)}, who then ${unbacked.length === 1 ? "has" : "have"} none.`}
            </p>
          )}
        </>
      )}
    </Page>
  );
}
