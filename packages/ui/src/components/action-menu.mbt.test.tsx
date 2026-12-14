// @vitest-environment jsdom
/**
 * Model-based test of ActionMenu (WAI-ARIA menu button): opening by click
 * (nothing highlighted) or by keys (ArrowDown/Enter/Space: first item,
 * ArrowUp: last), ArrowUp/Down wrapping, Home/End, typeahead, Enter and
 * clicks on items (disabled items highlight but never run; keepOpen items
 * keep the menu open), Esc returning focus to the trigger and outside
 * presses. The model predicts open, the highlighted item, focus and every
 * onSelect call.
 */
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, eventually, finish, mount, settle, timeoutFor, SEED } from "../test/dom";
import { ActionMenu, type ActionItem } from "./action-menu";
import { layerOpen } from "./dialog";

type Item = { label: string; disabled?: boolean; keepOpen?: boolean; danger?: boolean };
const ITEMS: Item[] = [{ label: "Copy link" }, { label: "Export", disabled: true }, { label: "Pin", keepOpen: true }, { label: "Archive", danger: true }];
const N = ITEMS.length;

/** `typed`: one typeahead key per sequence (a fresh mount), so its buffer
 * never carries keys from an earlier step. */
/** `pointer`: the item under the pointer (hovering it again moves nothing). */
type Model = {
  open: boolean;
  hl: number | null;
  selected: string[];
  focus: "trigger" | "menu" | "elsewhere" | "any";
  typed: boolean;
  pointer: number | null;
};
type Real = { user: ReturnType<typeof mount>["user"]; selected: string[] };

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("ActionMenu", {
  states: ["closed", "open", "open:highlighted"],
  transitions: ["click_trigger", "key_open", "arrow", "home_end", "typeahead", "enter", "click_item", "hover", "escape", "outside"],
  guards: ["item:enabled", "item:keeps_open", "typeahead:match"],
  invariants: ["menu_iff_open", "highlight", "on_select_calls", "focus", "layer_open", "expanded", "danger_marked", "separator"],
});
const stateOf = (m: Model) => (!m.open ? "closed" : m.hl === null ? "open" : "open:highlighted");
const trigger = () => screen.getByRole("button", { name: "Task actions" });

async function check(m: Model, r: Real) {
  await eventually(() => {
    const menu = screen.queryByRole("menu");
    expect(!!menu).toBe(m.open);
    cov.invariant("menu_iff_open");
    expect(layerOpen()).toBe(m.open);
    cov.invariant("layer_open");
    expect(trigger().getAttribute("aria-expanded")).toBe(String(m.open));
    cov.invariant("expanded");
    if (m.open) {
      expect(menu!.querySelector("[data-highlighted]")?.textContent ?? null).toBe(m.hl === null ? null : ITEMS[m.hl].label);
      cov.invariant("highlight");
      expect(screen.getByRole("menuitem", { name: "Archive" }).hasAttribute("data-danger")).toBe(true);
      cov.invariant("danger_marked");
      expect(menu!.querySelectorAll('[role="separator"]').length).toBe(1);
      cov.invariant("separator");
    }
    expect(r.selected).toEqual(m.selected);
    cov.invariant("on_select_calls");
    const a = document.activeElement;
    if (m.focus === "trigger") expect(a).toBe(trigger());
    if (m.focus === "menu") expect(!!a?.closest('[role="menu"]')).toBe(true);
    if (m.focus === "elsewhere") expect(a).toBe(screen.getByRole("button", { name: "Elsewhere" }));
    cov.invariant("focus");
  });
}

function activate(m: Model, i: number) {
  const it = ITEMS[i];
  cov.guard("item:enabled", !it.disabled);
  if (it.disabled) return;
  m.selected.push(it.label);
  cov.guard("item:keeps_open", !!it.keepOpen);
  if (!it.keepOpen) Object.assign(m, { open: false, hl: null, focus: "trigger" });
}

type Cmd = fc.AsyncCommand<Model, Real>;
const cmd = (name: string, label: string, when: (m: Readonly<Model>) => boolean, run: (m: Model, r: Real) => Promise<void>): Cmd => ({
  check: when,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r);
    if (!m.open || name === "click_trigger") m.pointer = null;
    await settle();
    cov.transition(from, name, stateOf(m));
    await check(m, r);
  },
  toString: () => label,
});
const closed = (m: Readonly<Model>) => !m.open;
const open = (m: Readonly<Model>) => m.open;
const cmds = [
  fc.constant(
    cmd("click_trigger", "click(trigger)", () => true, async (m, r) => {
      if (m.open) Object.assign(m, { open: false, hl: null, focus: "trigger" });
      else Object.assign(m, { open: true, hl: null, focus: "menu" });
      await r.user.click(trigger());
    }),
  ),
  fc.constantFrom("ArrowDown", "ArrowUp", "Enter", " ").map((k) =>
    cmd("key_open", `focus trigger + ${k === " " ? "Space" : k}`, closed, async (m, r) => {
      trigger().focus();
      Object.assign(m, { open: true, hl: k === "ArrowUp" ? N - 1 : 0, focus: "menu" });
      await r.user.keyboard(k === " " ? "[Space]" : `{${k}}`);
    }),
  ),
  fc.constantFrom("ArrowDown", "ArrowUp").map((k) =>
    cmd("arrow", k, open, async (m, r) => {
      const d = k === "ArrowDown" ? 1 : -1;
      m.hl = m.hl === null ? (d > 0 ? 0 : N - 1) : (m.hl + d + N) % N;
      await r.user.keyboard(`{${k}}`);
    }),
  ),
  fc.constantFrom("Home", "End").map((k) =>
    cmd("home_end", k, open, async (m, r) => {
      m.hl = k === "Home" ? 0 : N - 1;
      await r.user.keyboard(`{${k}}`);
    }),
  ),
  fc.constantFrom("c", "e", "p", "a", "z").map((ch) =>
    cmd("typeahead", `type(${ch})`, (m) => m.open && !m.typed, async (m, r) => {
      m.typed = true;
      const found = ITEMS.findIndex((it) => it.label.toLowerCase().startsWith(ch));
      cov.guard("typeahead:match", found >= 0);
      if (found >= 0) m.hl = found;
      await r.user.keyboard(ch);
    }),
  ),
  fc.constant(
    cmd("enter", "Enter", (m) => m.open && m.hl !== null, async (m, r) => {
      activate(m, m.hl!);
      await r.user.keyboard("{Enter}");
    }),
  ),
  fc.nat({ max: N - 1 }).map((i) =>
    cmd("click_item", `click(${ITEMS[i].label})`, open, async (m, r) => {
      // The pointer moving onto it highlights it; a click on an enabled
      // item highlights it even under a resting pointer (a disabled one
      // takes no focus).
      if (m.pointer !== i || !ITEMS[i].disabled) m.hl = i;
      m.pointer = i;
      activate(m, i);
      await r.user.click(screen.getByRole("menuitem", { name: ITEMS[i].label }));
    }),
  ),
  fc.nat({ max: N - 1 }).map((i) =>
    cmd("hover", `hover(${ITEMS[i].label})`, open, async (m, r) => {
      if (m.pointer !== i) m.hl = i;
      m.pointer = i;
      await r.user.hover(screen.getByRole("menuitem", { name: ITEMS[i].label }));
    }),
  ),
  fc.constant(
    cmd("escape", "Esc", open, async (m, r) => {
      Object.assign(m, { open: false, hl: null, focus: "trigger" });
      await r.user.keyboard("{Escape}");
    }),
  ),
  fc.constant(
    cmd("outside", "click(elsewhere)", open, async (m, r) => {
      Object.assign(m, { open: false, hl: null, focus: "elsewhere" });
      await r.user.click(screen.getByRole("button", { name: "Elsewhere" }));
    }),
  ),
];

describe("ActionMenu model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, cmds, { maxCommands: 20 }), async (seq) => {
          cov.sequence();
          const selected: string[] = [];
          const items: ActionItem[] = ITEMS.map((it) => ({ ...it, onSelect: () => selected.push(it.label) }));
          items.splice(3, 0, "separator");
          const { user } = mount(
            <div>
              <ActionMenu label="Task actions" items={items} />
              <button type="button">Elsewhere</button>
            </div>,
          );
          const m: Model = { open: false, hl: null, selected: [], focus: "any", typed: false, pointer: null };
          cov.state(stateOf(m));
          await fc.asyncModelRun(() => ({ model: m, real: { user, selected } }), seq);
          await settle();
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config, 800),
  );
});
