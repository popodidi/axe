// @vitest-environment jsdom
/**
 * Model-based test of Button and the stateless primitives' branches. Button
 * is stateful from its parent's side: a generated sequence toggles busy and
 * disabled, changes variant/size/icon and clicks; the model predicts whether
 * the click reached onClick (never while busy or disabled), aria-busy, the
 * width-keeping label and the class set. The display primitives (Tag,
 * StatusPill, LabelChips, Panel, Table cells, Skeleton, Alert, LiveDot,
 * Input, Search, ...) are rendered with generated props and checked against
 * the same contract their code documents, so every branch renders once.
 */
import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, finish, mount, timeoutFor, SEED } from "../test/dom";
import { LabelChips, OneLine, StatusIcon, StatusPill, Tag } from "./badge";
import { Button, type ButtonProps } from "./button";
import styles from "./button.module.css";
import { Alert, EmptyState, Kbd, LiveDot, Skeleton } from "./feedback";
import { Input, Search } from "./field";
import { Panel, PanelHead } from "./panel";
import { SectionLabel } from "./section-label";
import { Table, Td, Th } from "./table";

type Variant = NonNullable<ButtonProps["variant"]>;
const VARIANTS: Variant[] = ["primary", "secondary", "ghost", "link", "nav", "danger"];
type Props = { variant: Variant; size: "md" | "sm"; icon: boolean; busy: boolean; disabled: boolean };
type Model = Props & { clicks: number };
type Real = { user: ReturnType<typeof mount>["user"]; set: (p: Partial<Props>) => void; clicks: () => number };

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("Button", {
  states: ["default", "busy", "disabled", "busy+disabled"],
  transitions: ["click", "busy", "disabled", "variant", "size", "icon"],
  guards: ["click:reaches_handler"],
  invariants: ["clicks_match", "aria_busy", "label_kept", "disabled_attr", "variant_class", "size_class", "icon_class"],
});
const stateOf = (m: Model) =>
  m.busy && m.disabled ? "busy+disabled" : m.busy ? "busy" : m.disabled ? "disabled" : "default";

function check(m: Model, r: Real) {
  const b = screen.getByRole("button", { name: "Save" });
  expect(r.clicks()).toBe(m.clicks);
  cov.invariant("clicks_match");
  expect(b.getAttribute("aria-busy")).toBe(m.busy ? "true" : null);
  cov.invariant("aria_busy");
  // Busy keeps the label in the box (invisible) so the width never moves.
  expect(!!b.querySelector(`.${styles.label}`)).toBe(m.busy);
  expect(b.textContent).toBe("Save");
  cov.invariant("label_kept");
  expect((b as HTMLButtonElement).disabled).toBe(m.disabled);
  cov.invariant("disabled_attr");
  expect(b.classList.contains(styles[m.variant])).toBe(true);
  cov.invariant("variant_class");
  expect(b.classList.contains(styles.sm)).toBe(m.size === "sm" && m.variant !== "link" && m.variant !== "nav");
  cov.invariant("size_class");
  expect(b.classList.contains(styles.icon)).toBe(m.icon);
  cov.invariant("icon_class");
}

type Cmd = fc.AsyncCommand<Model, Real>;
const cmd = (name: string, label: string, run: (m: Model, r: Real) => Promise<void> | void): Cmd => ({
  check: () => true,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r);
    cov.transition(from, name, stateOf(m));
    check(m, r);
  },
  toString: () => label,
});
const cmds = [
  fc.constant(
    cmd("click", "click", async (m, r) => {
      const reaches = !m.busy && !m.disabled;
      cov.guard("click:reaches_handler", reaches);
      if (reaches) m.clicks++;
      await r.user.click(screen.getByRole("button", { name: "Save" }));
    }),
  ),
  fc.boolean().map((v) => cmd("busy", `busy=${v}`, (m, r) => void ((m.busy = v), r.set({ busy: v })))),
  fc.boolean().map((v) => cmd("disabled", `disabled=${v}`, (m, r) => void ((m.disabled = v), r.set({ disabled: v })))),
  fc.constantFrom(...VARIANTS).map((v) => cmd("variant", `variant=${v}`, (m, r) => void ((m.variant = v), r.set({ variant: v })))),
  fc.constantFrom("md" as const, "sm" as const).map((v) => cmd("size", `size=${v}`, (m, r) => void ((m.size = v), r.set({ size: v })))),
  fc.boolean().map((v) => cmd("icon", `icon=${v}`, (m, r) => void ((m.icon = v), r.set({ icon: v })))),
];

function Harness({ start, bind }: { start: Props; bind: (set: (p: Partial<Props>) => void, clicks: () => number) => void }) {
  const [p, setP] = useState(start);
  const [clicks, setClicks] = useState(0);
  bind((n) => setP((o) => ({ ...o, ...n })), () => clicks);
  return (
    <Button {...p} onClick={() => setClicks((c) => c + 1)}>
      Save
    </Button>
  );
}

const STATES = ["pending", "in_progress", "blocked", "waiting", "escalated", "done", "unknown"];

describe("Button model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      const props = fc.record({
        variant: fc.constantFrom(...VARIANTS),
        size: fc.constantFrom("md" as const, "sm" as const),
        icon: fc.boolean(),
        busy: fc.boolean(),
        disabled: fc.boolean(),
      });
      await runMbt(
        fc.asyncProperty(props, mbtCommands(config, cmds, { maxCommands: 20 }), async (start, seq) => {
          cov.sequence();
          let set!: Real["set"];
          let clicks!: () => number;
          const { user } = mount(<Harness start={start} bind={(s, c) => ((set = s), (clicks = c))} />);
          const real: Real = { user, set: (p) => act(() => set(p)), clicks: () => clicks() };
          const m: Model = { ...start, clicks: 0 };
          cov.state(stateOf(m));
          check(m, real);
          await fc.asyncModelRun(() => ({ model: m, real }), seq);
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config),
  );
});

// The display primitives: every documented branch, from generated props.
const display = new Coverage("Display primitives", {
  states: [
    ...STATES.map((s) => `StatusPill:${s}`),
    "LabelChips:none",
    "LabelChips:fit",
    "LabelChips:more",
    "Tag:mono",
    "Tag:plain",
    "OneLine",
    "Skeleton",
    "Alert",
    "EmptyState",
    "Kbd",
    "LiveDot:live",
    "LiveDot:idle",
    "Input:compact",
    "Input:regular",
    "Search",
    "Panel:meta",
    "Panel:plain",
    "SectionLabel:title",
    "SectionLabel:plain",
    "Td:flags",
  ],
  invariants: ["status_icon", "chips_cap", "skeleton_lines", "roles", "live_attr", "cell_classes"],
});

describe("Display primitives", () => {
  it(`render every branch over ${config.cases} generated prop sets (seed ${config.seed})`, () => {
    runMbt(
      fc.property(
        fc.constantFrom(...STATES),
        fc.array(fc.constantFrom("ops", "cloud", "ui", "infra", "docs"), { maxLength: 5 }).map((l) => [...new Set(l)]),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        fc.boolean(),
        fc.record({ numeric: fc.boolean(), mono: fc.boolean(), primary: fc.boolean(), zero: fc.boolean(), truncate: fc.boolean() }),
        (state, labels, max, lines, flag, flag2, cell) => {
          display.sequence();
          const { container, unmount } = render(
            <div>
              <StatusPill state={state}>{state}</StatusPill>
              <StatusIcon state={state} />
              <LabelChips labels={labels} max={max} />
              <Tag mono={flag}>tag</Tag>
              <OneLine>one long line</OneLine>
              <Skeleton label="Loading" lines={lines} />
              <Alert>broke</Alert>
              <EmptyState>nothing</EmptyState>
              <Kbd>Esc</Kbd>
              <LiveDot live={flag} />
              <Input compact={flag} aria-label="name" />
              <Search aria-label="find" />
              <Panel aria-label="panel">
                <PanelHead label="Head" meta={flag2 ? "meta" : undefined} />
              </Panel>
              <SectionLabel title={flag}>Section</SectionLabel>
              <Table>
                <tbody>
                  <tr>
                    <Th numeric={cell.numeric} mono={cell.mono}>
                      h
                    </Th>
                    <Td {...cell}>c</Td>
                  </tr>
                </tbody>
              </Table>
            </div>,
          );
          const pill = container.querySelector(`[data-state="${state}"]`)!;
          expect(!!pill.querySelector("svg")).toBe(state !== "unknown");
          display.state(`StatusPill:${state}`);
          display.invariant("status_icon");
          const chips = screen.queryByLabelText(/^Labels:/);
          if (!labels.length) {
            expect(chips).toBeNull();
            display.state("LabelChips:none");
          } else {
            const shown = chips!.querySelectorAll("span[aria-hidden]");
            const rest = labels.length - max;
            expect(shown.length).toBe(Math.min(labels.length, max) + (rest > 0 ? 1 : 0));
            if (rest > 0) expect(shown[shown.length - 1].textContent).toBe(`+${rest}`);
            display.state(rest > 0 ? "LabelChips:more" : "LabelChips:fit");
          }
          display.invariant("chips_cap");
          display.state(flag ? "Tag:mono" : "Tag:plain");
          display.state("OneLine");
          expect(screen.getByRole("status", { name: "Loading" }).children.length).toBe(lines);
          display.state("Skeleton");
          display.invariant("skeleton_lines");
          expect(screen.getByRole("alert").textContent).toBe("broke");
          expect(screen.getByRole("searchbox", { name: "find" })).toBeTruthy();
          expect(screen.getByRole("region", { name: "panel" }).querySelector("h3")?.textContent).toBe("Head");
          ["Alert", "EmptyState", "Kbd", "Search"].forEach((s) => display.state(s));
          display.state(flag ? "Input:compact" : "Input:regular");
          display.state(flag2 ? "Panel:meta" : "Panel:plain");
          display.state(flag ? "SectionLabel:title" : "SectionLabel:plain");
          display.invariant("roles");
          expect(container.querySelector("[data-live]")?.getAttribute("data-live")).toBe(String(flag));
          display.state(flag ? "LiveDot:live" : "LiveDot:idle");
          display.invariant("live_attr");
          const td = container.querySelector("td")!;
          const any = Object.values(cell).some(Boolean);
          expect(td.hasAttribute("class")).toBe(any);
          display.state("Td:flags");
          display.invariant("cell_classes");
          unmount();
        },
      ),
      config,
      COMMAND,
    );
    finish(display, config);
  });
});
