/** The lists below the live work in the full view of Pulse. */
import type { Bar, Block, Card, Row } from "./blocks";
import { nodeTitle, runtimeGroups, runtimeStatus } from "./nodes";
import { ownerKey, serviceOwner } from "./pulse";
import type { PulseData } from "./widget-pulse";
import { waiting } from "./widget";
import { routineRows } from "./routine-rows";
import { when } from "./runtime-rows";
import { modelBars, quotaBar, type QuotaBar } from "./runtimes";
import { serviceDetail, serviceTime, serviceTone, stateWord } from "./widget-services";

function quota(q: QuotaBar): Bar {
  return {
    label: q.window,
    about: q.window,
    text: [q.meter.text, q.suffix].filter(Boolean).join(" "),
    detail: q.note ?? undefined,
    percent: q.meter.share === null ? null : q.meter.share * 100,
    high: q.meter.over,
  };
}

/** Account first. One model can be out while the login and other models are fine. */
export function pulseRuntimes(d: PulseData, now: number): Block {
  const groups = runtimeGroups(d.nodes?.nodes ?? [], (node) => d[`runtimes:${node}`]);
  const at = (t: number) => when(t, now);
  const items = groups.flatMap((g) => g.runtimes.map((r): Card => {
    const { word, tone } = runtimeStatus(r);
    const account = quotaBar(r, at, now / 1000);
    const models = modelBars(r, at, now / 1000) ?? [];
    const bars = [...(account ? [account] : []), ...models].map(quota);
    const blocks: Block[] = bars.length ? [{ type: "bars", items: bars }] : [];
    if (r.state !== "ok" && r.last_failure?.message) blocks.push({ type: "text", text: r.last_failure.message, quiet: true });
    return {
      key: `${g.key}/${r.name}`, title: r.display_name || r.name, mark: { tone }, state: word,
      note: g.node ? nodeTitle(g.node) : undefined,
      blocks,
    };
  }));
  const blocks: Block[] = items.length ? [{ type: "cards", of: "runtime", items }] : [];
  if (groups.some((g) => g.state === "failed")) blocks.push({ type: "notice", kind: "error", text: "Couldn’t load runtimes.", action: { label: "Retry", action: { reload: "runtimes" } } });
  if (groups.some((g) => g.state === "loading")) blocks.push({ type: "loading", label: "Loading runtimes…", rows: 2 });
  if (!blocks.length) blocks.push({ type: "notice", kind: "empty", text: "No runtimes to show." });
  return { type: "section", title: "Runtimes", blocks };
}

export function pulseSchedules(d: PulseData, bot: string, now: number): Block[] {
  const section = (title: string, key: "services" | "routines", rows: Row[]): Block => {
    const snap = d[key];
    const block: Block = waiting(snap, rows.length)
      ? { type: "loading", label: `Loading ${key}…`, rows: 2 }
      : snap?.status === "error"
        ? { type: "notice", kind: "error", text: `Couldn’t load ${key}.`, action: { label: "Retry", action: { reload: key } } }
        : rows.length ? { type: "list", label: title, rows } : { type: "notice", kind: "empty", text: `No ${key} to show.` };
    return { type: "section", key, title, blocks: [block] };
  };
  const services = (d.services?.services ?? []).filter((s) => !bot || serviceOwner(s) === bot);
  const routines = (d.routines?.routines ?? []).filter((r) => !r.archived && (!bot || ownerKey(r.owner) === bot));
  return [
    section("Services", "services", services.map((s) => ({
      key: `service-${s.name}`, title: s.name, whole: true, mark: { tone: serviceTone(s) }, state: stateWord(s),
      by: serviceOwner(s), took: serviceTime(s, now), detail: serviceDetail(s),
    }))),
    section("Routines", "routines", routineRows(routines, now)),
  ];
}
