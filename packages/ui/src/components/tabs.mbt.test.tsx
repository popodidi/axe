// @vitest-environment jsdom
/**
 * Model-based test of Tabs (controlled): clicks ask the parent to change
 * (onChange, even for the selected tab), the parent may also move the value
 * itself (a restored URL); exactly the model's tab is selected, the
 * indicator sits under it (jsdom has no layout: each tab gets a distinct
 * stubbed offset and width) and is ready after its first frame, and a click
 * leaves focus on the clicked tab.
 */
import { act, screen } from "@testing-library/react";
import { useState } from "react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, eventually, finish, mount, timeoutFor, SEED } from "../test/dom";
import { Tabs } from "./tabs";

const TABS = ["Spec", "Events", "Runs", "Artifacts"];
type Model = { value: string; changes: string[] };
type Real = { user: ReturnType<typeof mount>["user"]; changes: string[]; set: (v: string) => void };

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("Tabs", {
  states: TABS,
  transitions: ["click", "restore"],
  guards: ["click:other_tab"],
  invariants: ["one_selected", "on_change_calls", "indicator_ready", "indicator_under_selected", "focus_on_clicked", "tablist_name"],
});

// Stub layout: tab i sits at 100·i px and is 40 + 10·i px wide, so a stuck
// or misplaced underline shows as a wrong --tab-left / --tab-width.
const at = (el: HTMLElement) => TABS.indexOf(el.getAttribute("data-label") ?? "");
const stubs = {
  offsetLeft: (el: HTMLElement) => (at(el) < 0 ? 0 : 100 * at(el)),
  offsetWidth: (el: HTMLElement) => (at(el) < 0 ? 0 : 40 + 10 * at(el)),
};
const saved = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const);
beforeAll(() => {
  for (const [k, f] of Object.entries(stubs))
    Object.defineProperty(HTMLElement.prototype, k, { configurable: true, get() { return f(this); } });
});
afterAll(() => {
  for (const [k, d] of saved) if (d) Object.defineProperty(HTMLElement.prototype, k, d);
});

function indicatorUnder(m: Model) {
  const bar = document.querySelector<HTMLElement>('[role="tablist"] > [aria-hidden]')!;
  const i = TABS.indexOf(m.value);
  expect([bar.style.getPropertyValue("--tab-left"), bar.style.getPropertyValue("--tab-width")]).toEqual([
    `${100 * i}px`,
    `${40 + 10 * i}px`,
  ]);
  cov.invariant("indicator_under_selected");
}

function check(m: Model, r: Real) {
  expect(screen.getByRole("tablist", { name: "Task" })).toBeTruthy();
  cov.invariant("tablist_name");
  const selected = screen.getAllByRole("tab").filter((t) => t.getAttribute("aria-selected") === "true");
  expect(selected.map((t) => t.textContent)).toEqual([m.value]);
  cov.invariant("one_selected");
  expect(r.changes).toEqual(m.changes);
  cov.invariant("on_change_calls");
}

type Cmd = fc.AsyncCommand<Model, Real>;
const cmds = [
  fc.constantFrom(...TABS).map(
    (t): Cmd => ({
      check: () => true,
      async run(m, r) {
        const from = m.value;
        cov.guard("click:other_tab", t !== m.value);
        m.changes.push(t);
        m.value = t;
        await r.user.click(screen.getByRole("tab", { name: t }));
        cov.transition(from, "click", m.value);
        check(m, r);
        await eventually(() => expect(document.querySelector("[data-ready]")).toBeTruthy());
        cov.invariant("indicator_ready");
        await eventually(() => indicatorUnder(m));
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: t }));
        cov.invariant("focus_on_clicked");
      },
      toString: () => `click(${t})`,
    }),
  ),
  fc.constantFrom(...TABS).map(
    (t): Cmd => ({
      check: () => true,
      async run(m, r) {
        const from = m.value;
        m.value = t;
        act(() => r.set(t));
        cov.transition(from, "restore", m.value);
        check(m, r);
        await eventually(() => indicatorUnder(m));
      },
      toString: () => `restore(${t})`,
    }),
  ),
];

function Harness({ start, changes, bind }: { start: string; changes: string[]; bind: (set: (v: string) => void) => void }) {
  const [value, setValue] = useState(start);
  bind(setValue);
  return (
    <Tabs
      aria-label="Task"
      tabs={TABS}
      value={value}
      onChange={(t) => {
        changes.push(t);
        setValue(t);
      }}
    />
  );
}

describe("Tabs model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(fc.constantFrom(...TABS), mbtCommands(config, cmds, { maxCommands: 15 }), async (start, seq) => {
          cov.sequence();
          const changes: string[] = [];
          let set!: (v: string) => void;
          const { user } = mount(<Harness start={start} changes={changes} bind={(s) => (set = s)} />);
          const m: Model = { value: start, changes: [] };
          const r: Real = { user, changes, set: (v) => set(v) };
          cov.state(start);
          check(m, r);
          await eventually(() => indicatorUnder(m));
          await fc.asyncModelRun(() => ({ model: m, real: r }), seq);
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config),
  );
});
