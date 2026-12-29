import type { Pin, PinList, Result } from "@axe-os/api-types";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub } from "./hub";
import type { AxeTransport, PinsListSnapshot } from "./types";

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const pin = (name: string): Pin => ({ item: `widget:axe.${name}`, size: "wide" });
const ok = (...names: string[]): Result<PinList> => ({ ok: true, value: { pins: names.map(pin) } });
const names = (s: PinsListSnapshot) => s.pins?.map((p) => p.item.slice("widget:axe.".length)) ?? null;

function open(transport: Partial<AxeTransport>) {
  const hub = new AxeDataHub({ transport: transport as AxeTransport, coalesceMs: 0, topicPaceMs: 0 });
  const seen: PinsListSnapshot[] = [];
  const sub = hub.subscribe({ kind: "pins.list" }, (s) => seen.push(s));
  return { hub, seen, sub, now: () => hub.snapshot({ kind: "pins.list" }) };
}

describe("the pins", () => {
  it("are read once and again when another client changes them", async () => {
    const listPins = vi.fn(async () => ok("pulse"));
    const t = open({ listPins });
    await flush();
    expect(names(t.now())).toEqual(["pulse"]);
    listPins.mockResolvedValue(ok("tasks", "pulse"));
    t.hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    await flush();
    expect(listPins).toHaveBeenCalledTimes(1);
    t.hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["pins"] });
    await flush();
    await flush();
    expect(names(t.now())).toEqual(["tasks", "pulse"]);
  });

  it("are null, not an error, on a server without the list; any other refusal is an error", async () => {
    const old = open({ listPins: async () => ({ ok: false, status: 404, error: "not found" }) });
    await flush();
    expect(old.now()).toMatchObject({ status: "ready", pins: null, error: null });
    const refused = open({ listPins: async () => ({ ok: false, status: 403, error: "no" }) });
    await flush();
    expect(refused.now()).toMatchObject({ status: "error", pins: null, error: "no" });
  });

  it("follow the answer to a change, and stay when it is refused", async () => {
    const addPin = vi.fn(async () => ok("pulse", "tasks"));
    const t = open({ listPins: async () => ok("pulse"), addPin, removePin: async () => ({ ok: false, status: 404, error: "not pinned" }) });
    await flush();
    await t.hub.action({ type: "addPin", item: "widget:axe.tasks", size: "large", before: null });
    expect(addPin).toHaveBeenCalledWith({ item: "widget:axe.tasks", size: "large", before: null });
    expect(names(t.now())).toEqual(["pulse", "tasks"]);
    expect(await t.hub.action({ type: "removePin", item: "widget:axe.runs" })).toEqual({ ok: false, status: 404, error: "not pinned" });
    expect(names(t.now())).toEqual(["pulse", "tasks"]);
  });

  it("are read again when a read and a change crossed", async () => {
    let answer: (r: Result<PinList>) => void = () => {};
    const listPins = vi.fn(async () => ok("pulse"));
    const t = open({ listPins, setPin: () => new Promise((r) => (answer = r)) });
    await flush();
    const change = t.hub.action({ type: "setPin", item: "widget:axe.pulse", size: "small" });
    // Another client's change arrives before this one's older answer.
    listPins.mockResolvedValue(ok("pulse", "fleet"));
    t.hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["pins"] });
    await flush();
    answer(ok("pulse"));
    await change;
    await flush();
    expect(names(t.now())).toEqual(["pulse", "fleet"]);
  });

  it("ask for nothing while the view is paused", async () => {
    const listPins = vi.fn(async () => ok("pulse"));
    const t = open({ listPins });
    await flush();
    t.sub.setPaused(true);
    t.hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["pins"] });
    await flush();
    expect(listPins).toHaveBeenCalledTimes(1);
    t.sub.setPaused(false);
    await flush();
    expect(listPins).toHaveBeenCalledTimes(2);
  });
});
