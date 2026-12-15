// @vitest-environment jsdom
/**
 * Model-based test of Select (and Filter, a captioned Select): the rendered
 * listbox is the system under test; a reference model of the contract in
 * select.tsx predicts open/closed, the active option, the committed value
 * and every onChange call after each generated step (mouse, keys,
 * typeahead with its 700ms prefix window, Tab and outside presses), single
 * and multiple.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, eventually, finish, mount, timeoutFor, SEED } from "../test/dom";
import { Filter } from "./field";
import { Select, type Option } from "./select";

const OPTIONS: Option[] = [
  { value: "", label: "All" },
  { value: "alpha", label: "Alpha" },
  { value: "beta", label: "Beta" },
  { value: "gamma", label: "Gamma" },
  { value: "delta", label: "Delta" },
];
const N = OPTIONS.length;

type Model = {
  multiple: boolean;
  open: boolean;
  active: number;
  value: string;
  changes: string[];
  prefix: string;
  lastKey: number;
  now: number;
  /** The option under user-event's pointer: clicking it again moves
   * nothing, so it does not re-activate (`hover` is a bare pointermove and
   * leaves that pointer where it was). */
  pointer: number | null;
  /** Keyboard focus is on the trigger: a click or a pick puts it there and
   * the open list never takes it; Tab moves it on. Keys need it. */
  focused: boolean;
};
type Real = { user: ReturnType<typeof mount>["user"]; changes: string[] };

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("Select", {
  states: ["closed", "open", "closed:multiple", "open:multiple"],
  transitions: ["click", "arrow", "home_end", "enter_space", "escape", "tab", "focus", "typeahead", "pick", "hover", "outside"],
  guards: [
    "keys:open",
    "commit:value_changed",
    "commit:multiple_toggle",
    "escape:open",
    "typeahead:match",
    "typeahead:prefix_extends",
  ],
  invariants: ["expanded", "listbox_iff_open", "active_descendant", "committed_value", "selected_options", "on_change_calls", "trigger_text", "focus_on_trigger"],
});

const chosen = (m: Model) => (m.multiple ? m.value.split(",").filter(Boolean) : [m.value]);
const current = (m: Model) =>
  Math.max(
    0,
    OPTIONS.findIndex((o) => o.value === (m.multiple ? chosen(m)[0] || "" : m.value)),
  );
const stateOf = (m: Model) => `${m.open ? "open" : "closed"}${m.multiple ? ":multiple" : ""}`;
const reveal = (m: Model, at = current(m)) => {
  m.active = Math.min(N - 1, Math.max(0, at));
  m.open = true;
};
function commit(m: Model, i: number) {
  const o = OPTIONS[i];
  const toggle = m.multiple && !!o.value;
  cov.guard("commit:multiple_toggle", toggle);
  if (toggle) {
    const c = chosen(m);
    const next = (c.includes(o.value) ? c.filter((v) => v !== o.value) : [...c, o.value]).join(",");
    m.changes.push(next);
    m.value = next;
    return;
  }
  m.open = false;
  cov.guard("commit:value_changed", o.value !== m.value);
  if (o.value !== m.value) {
    m.changes.push(o.value);
    m.value = o.value;
  }
}

const trigger = () => screen.getByRole("combobox");

function check(m: Model, r: Real) {
  const t = trigger();
  expect(t.getAttribute("aria-expanded")).toBe(String(m.open));
  cov.invariant("expanded");
  const list = screen.queryByRole("listbox");
  expect(!!list).toBe(m.open);
  cov.invariant("listbox_iff_open");
  if (m.open) {
    const id = t.getAttribute("aria-activedescendant");
    expect(id && document.getElementById(id)?.getAttribute("data-value")).toBe(OPTIONS[m.active].value);
    const picked = screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected") === "true");
    const c = chosen(m);
    expect(picked).toEqual(OPTIONS.map((o) => (m.multiple && o.value ? c.includes(o.value) : o.value === m.value)));
    cov.invariant("selected_options");
  } else expect(t.hasAttribute("aria-activedescendant")).toBe(false);
  cov.invariant("active_descendant");
  expect(t.getAttribute("data-value")).toBe(m.value);
  cov.invariant("committed_value");
  expect(r.changes).toEqual(m.changes);
  cov.invariant("on_change_calls");
  const c = chosen(m);
  const sel = OPTIONS[current(m)];
  const text = m.multiple && c.length > 1 ? `${sel.label} +${c.length - 1}` : sel.label;
  expect(t.textContent).toBe(text);
  cov.invariant("trigger_text");
  if (m.focused) {
    expect(document.activeElement).toBe(t);
    cov.invariant("focus_on_trigger");
  }
}

type Cmd = fc.AsyncCommand<Model, Real>;
// No step puts focus back on the trigger behind the model's back: a focus
// loss (the list or a pick taking it) fails `focus_on_trigger`.
const step = (name: string, run: (m: Model, r: Real) => Promise<void>, when: (m: Readonly<Model>) => boolean = () => true): Cmd => ({
  check: when,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r);
    if (!m.open || name === "click" || name === "outside") m.pointer = null;
    cov.transition(from, name, stateOf(m));
    await eventually(() => check(m, r));
  },
  toString: () => name,
});

/** A key step: only with focus on the trigger (keys go where focus is). */
const keyed = (c: Cmd): Cmd => ({ ...c, check: (m) => m.focused && c.check(m) });
const key = (k: string) => (k === " " ? "[Space]" : `{${k}}`);
const cmds = [
  fc.constant(null).map(() => {
    const c = step("click", async (m, r) => {
      if (m.open) m.open = false;
      else reveal(m);
      m.focused = true;
      await r.user.click(trigger());
    });
    return c;
  }),
  fc.constantFrom("ArrowDown", "ArrowUp").map((k) => ({
    ...keyed(step("arrow", async (m, r) => {
      const d = k === "ArrowDown" ? 1 : -1;
      cov.guard("keys:open", m.open);
      if (m.open) m.active = (m.active + d + N) % N;
      else reveal(m, current(m) + d);
      await r.user.keyboard(key(k));
    })),
    toString: () => k,
  })),
  fc.constantFrom("Home", "End").map((k) => ({
    ...keyed(step("home_end", async (m, r) => {
      if (!m.open) reveal(m);
      else m.active = k === "Home" ? 0 : N - 1;
      await r.user.keyboard(key(k));
    })),
    toString: () => k,
  })),
  fc.constantFrom("Enter", " ").map((k) => ({
    ...keyed(step("enter_space", async (m, r) => {
      if (!m.open) reveal(m);
      else commit(m, m.active);
      await r.user.keyboard(key(k));
    })),
    toString: () => (k === " " ? "Space" : k),
  })),
  fc.constant(
    keyed(step("escape", async (m, r) => {
      cov.guard("escape:open", m.open);
      m.open = false;
      await r.user.keyboard("{Escape}");
    })),
  ),
  fc.constant(
    keyed(step("tab", async (m, r) => {
      Object.assign(m, { open: false, focused: false });
      await r.user.tab();
    })),
  ),
  // Focus comes back to the trigger (Shift+Tab, a screen reader).
  fc.constant(
    step(
      "focus",
      async (m) => {
        m.focused = true;
        act(() => trigger().focus());
      },
      (m) => !m.focused,
    ),
  ),
  fc.record({ ch: fc.constantFrom("a", "l", "p", "b", "g", "d", "x"), gap: fc.constantFrom(100, 800) }).map(({ ch, gap }) => ({
    ...keyed(step("typeahead", async (m, r) => {
      m.now += gap;
      vi.setSystemTime(m.now);
      const extends_ = m.now - m.lastKey <= 700;
      cov.guard("typeahead:prefix_extends", extends_);
      m.prefix = extends_ ? m.prefix + ch : ch;
      m.lastKey = m.now;
      const found = OPTIONS.findIndex((o) => o.label.toLowerCase().startsWith(m.prefix));
      cov.guard("typeahead:match", found >= 0);
      if (found >= 0) reveal(m, found);
      await r.user.keyboard(ch);
    })),
    toString: () => `type(${ch}, +${gap}ms)`,
  })),
  fc.nat({ max: N - 1 }).map((i) => ({
    ...step(
      "pick",
      async (m, r) => {
        // The pointer moving onto the option activates it.
        if (m.pointer !== i) m.active = i;
        m.pointer = i;
        commit(m, i);
        // A pick leaves focus on the trigger.
        m.focused = true;
        await r.user.click(screen.getAllByRole("option")[i]);
      },
      (m) => m.open,
    ),
    toString: () => `pick(${OPTIONS[i].label})`,
  })),
  fc.nat({ max: N - 1 }).map((i) => ({
    ...step(
      "hover",
      async (m) => {
        m.active = i;
        fireEvent.pointerMove(screen.getAllByRole("option")[i]);
      },
      (m) => m.open,
    ),
    toString: () => `hover(${OPTIONS[i].label})`,
  })),
  fc.constant(
    step("outside", async (m) => {
      m.open = false;
      fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
    }),
  ),
];

function Harness({ multiple, filter, start, changes }: { multiple: boolean; filter: boolean; start: string; changes: string[] }) {
  const [value, setValue] = useState(start);
  const onChange = (v: string) => {
    changes.push(v);
    setValue(v);
  };
  return (
    <div>
      {filter ? (
        <Filter label="Owner" value={value} options={OPTIONS} onChange={onChange} multiple={multiple} />
      ) : (
        <Select ariaLabel="Owner" value={value} options={OPTIONS} onChange={onChange} multiple={multiple} />
      )}
      <button type="button">Elsewhere</button>
    </div>
  );
}

beforeAll(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterAll(() => vi.useRealTimers());

describe("Select model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(
          fc.boolean(),
          fc.boolean(),
          fc.constantFrom("", "beta"),
          mbtCommands(config, cmds, { maxCommands: 25 }),
          async (multiple, filter, start, seq) => {
            cov.sequence();
            const changes: string[] = [];
            const now = 1_000_000;
            vi.setSystemTime(now);
            const { user } = mount(<Harness multiple={multiple} filter={filter} start={start} changes={changes} />);
            const m: Model = { multiple, open: false, active: 0, value: start, changes: [], prefix: "", lastKey: 0, now, pointer: null, focused: false };
            cov.state(stateOf(m));
            check(m, { user, changes });
            await fc.asyncModelRun(() => ({ model: m, real: { user, changes } }), seq);
          },
        ),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config),
  );
});
