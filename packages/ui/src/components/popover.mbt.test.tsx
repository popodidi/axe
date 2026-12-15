// @vitest-environment jsdom
/**
 * Model-based tests of the floating readouts: Popover (click toggle, Esc,
 * outside press; focus moves in and back to the trigger), Tooltip (keyboard
 * focus opens at once, pointer hover after the shared 400ms delay; blur
 * closes it (even under the pointer), so do the pointer leaving and Esc;
 * never a layer) and AnchoredPopover (follows an anchor
 * the caller tracks, never takes focus, Esc calls onClose).
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, eventually, finish, mount, settle, timeoutFor, SEED } from "../test/dom";
import { layerOpen } from "./dialog";
import { AnchoredPopover, Popover, PopoverRow, Tooltip, TooltipProvider } from "./popover";

type User = ReturnType<typeof mount>["user"];
const config = mbtConfig({ seed: SEED });

// ---- Popover ------------------------------------------------------------

type PModel = { open: boolean; returned: boolean };
const pcov = new Coverage("Popover", {
  states: ["closed", "open"],
  transitions: ["click", "escape", "outside"],
  guards: ["click:opens"],
  invariants: ["popup_iff_open", "layer_open", "expanded", "focus_inside", "focus_returns", "title"],
});
const trigger = () => screen.getByRole("button", { name: "Next runs" });

async function pcheck(m: PModel) {
  await eventually(() => {
    const p = screen.queryByRole("dialog", { name: "Cron 0 9 * * 1" });
    expect(!!p).toBe(m.open);
    pcov.invariant("popup_iff_open");
    pcov.invariant("title");
    expect(layerOpen()).toBe(m.open);
    pcov.invariant("layer_open");
    expect(trigger().getAttribute("aria-expanded")).toBe(String(m.open));
    pcov.invariant("expanded");
    if (m.open) {
      expect(p!.contains(document.activeElement)).toBe(true);
      pcov.invariant("focus_inside");
    } else if (m.returned) {
      expect(document.activeElement).toBe(trigger());
      pcov.invariant("focus_returns");
    }
  });
}
type PCmd = fc.AsyncCommand<PModel, User>;
const pcmd = (name: string, when: (m: Readonly<PModel>) => boolean, run: (m: PModel, u: User) => Promise<void>): PCmd => ({
  check: when,
  async run(m, u) {
    const from = m.open ? "open" : "closed";
    await run(m, u);
    await settle();
    pcov.transition(from, name, m.open ? "open" : "closed");
    await pcheck(m);
  },
  toString: () => name,
});
const pcmds = [
  fc.constant(
    pcmd("click", () => true, async (m, u) => {
      pcov.guard("click:opens", !m.open);
      Object.assign(m, { open: !m.open, returned: m.open });
      await u.click(trigger());
    }),
  ),
  fc.constant(
    pcmd("escape", (m) => m.open, async (m, u) => {
      Object.assign(m, { open: false, returned: true });
      await u.keyboard("{Escape}");
    }),
  ),
  fc.constant(
    pcmd("outside", (m) => m.open, async (m, u) => {
      // Pressing another control moves focus there.
      Object.assign(m, { open: false, returned: false });
      await u.click(screen.getByRole("button", { name: "Elsewhere" }));
    }),
  ),
];

describe("Popover model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, pcmds, { maxCommands: 15 }), async (seq) => {
          pcov.sequence();
          const { user } = mount(
            <div>
              <Popover title="Cron 0 9 * * 1" trigger={<button type="button">Next runs</button>}>
                <PopoverRow label="Mon" value="09:00" />
                <a href="#runs">All runs</a>
              </Popover>
              <button type="button">Elsewhere</button>
            </div>,
          );
          const m: PModel = { open: false, returned: false };
          pcov.state("closed");
          await fc.asyncModelRun(() => ({ model: m, real: user }), seq);
          await settle();
        }),
        config,
        COMMAND,
      );
      finish(pcov, config);
    },
    timeoutFor(config),
  );
});

// ---- Tooltip ------------------------------------------------------------

// Hover waits real time for the 400ms delay: a fifth of the cases, 40 or more.
const tooltipCases = Math.max(40, Math.ceil(config.cases / 5));

/** `closedAt`: when it last closed; within 400ms a hover opens it at once
 * (the provider's warm window: moving between tooltips skips the delay). */
type TModel = { open: boolean; focused: boolean; hovered: boolean; closedAt: number };
const WARM_MS = 400;
const tcov = new Coverage("Tooltip", {
  states: ["closed", "open"],
  transitions: ["focus", "blur", "hover", "leave", "escape"],
  guards: ["hover:after_delay", "hover:warm"],
  invariants: ["tooltip_iff_open", "never_a_layer", "describes_trigger"],
});
const cell = () => screen.getByRole("button", { name: "grafana writer…" });

async function tcheck(m: TModel) {
  await eventually(() => {
    const t = screen.queryByRole("tooltip");
    expect(!!t).toBe(m.open);
    tcov.invariant("tooltip_iff_open");
    if (t) expect(t.textContent).toBe("grafana writer with a long label");
    tcov.invariant("describes_trigger");
    expect(layerOpen()).toBe(false);
    tcov.invariant("never_a_layer");
  });
}
type TCmd = fc.AsyncCommand<TModel, User>;
const tcmd = (name: string, label: string, when: (m: Readonly<TModel>) => boolean, run: (m: TModel, u: User) => Promise<void>): TCmd => ({
  check: when,
  async run(m, u) {
    const from = m.open ? "open" : "closed";
    await run(m, u);
    if (from === "open" && !m.open) m.closedAt = performance.now();
    await settle();
    tcov.transition(from, name, m.open ? "open" : "closed");
    await tcheck(m);
  },
  toString: () => label,
});
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
const tcmds = [
  fc.constant(
    tcmd("focus", "focus", (m) => !m.focused, async (m, u) => {
      // Keyboard focus (focus-visible) opens it at once.
      Object.assign(m, { focused: true, open: true });
      await u.tab();
      if (document.activeElement !== cell()) act(() => cell().focus());
    }),
  ),
  fc.constant(
    tcmd("blur", "blur", (m) => m.focused, async (m, u) => {
      // Blur closes it, even under the pointer (until the next hover).
      Object.assign(m, { focused: false, open: false });
      await u.tab();
    }),
  ),
  fc.constantFrom(100, 450).map((ms) =>
    tcmd("hover", `hover(${ms}ms)`, (m) => !m.hovered, async (m, u) => {
      const warm = performance.now() - m.closedAt < WARM_MS;
      tcov.guard("hover:warm", warm);
      const after = ms >= 400;
      if (!warm) tcov.guard("hover:after_delay", after);
      Object.assign(m, { hovered: true, open: m.open || warm || after });
      await u.hover(cell());
      await wait(ms);
    }),
  ),
  fc.constant(
    tcmd("leave", "leave", (m) => m.hovered, async (m, u) => {
      // The pointer leaving closes it too (Base UI's hover interaction).
      Object.assign(m, { hovered: false, open: false });
      await u.unhover(cell());
    }),
  ),
  fc.constant(
    tcmd("escape", "Esc", (m) => m.open && m.focused, async (m, u) => {
      m.open = false;
      await u.keyboard("{Escape}");
    }),
  ),
];

describe("Tooltip model", () => {
  it(
    `matches the model over ${tooltipCases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, tcmds, { maxCommands: 8 }), async (seq) => {
          tcov.sequence();
          const { user } = mount(
            <TooltipProvider>
              <button type="button">Before</button>
              <Tooltip content="grafana writer with a long label">
                <button type="button">grafana writer…</button>
              </Tooltip>
              <button type="button">After</button>
            </TooltipProvider>,
          );
          act(() => screen.getByRole("button", { name: "Before" }).focus());
          const m: TModel = { open: false, focused: false, hovered: false, closedAt: -Infinity };
          tcov.state("closed");
          await fc.asyncModelRun(() => ({ model: m, real: user }), seq);
          await settle();
        }),
        { ...config, cases: tooltipCases },
        COMMAND,
      );
      finish(tcov, config);
    },
    timeoutFor(config, 1500),
  );
});

// ---- AnchoredPopover ---------------------------------------------------

type AModel = { point: number | null; closes: number };
const acov = new Coverage("AnchoredPopover", {
  states: ["closed", "open"],
  transitions: ["point", "clear", "escape"],
  invariants: ["readout_iff_anchor", "readout_matches_point", "focus_stays_on_point", "on_close_calls", "not_a_layer"],
});
const POINTS = ["Mon", "Tue", "Wed"];

function AHarness({ real }: { real: { set?: (p: number | null) => void; closes: number } }) {
  const [point, setPoint] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<Element | null>(null);
  real.set = (p) => {
    setPoint(p);
    setAnchor(p === null ? null : document.querySelector(`[data-point="${p}"]`));
  };
  return (
    <div>
      {POINTS.map((p, i) => (
        <button key={p} type="button" data-point={i}>
          {p}
        </button>
      ))}
      <AnchoredPopover
        anchor={anchor}
        title={point === null ? "" : POINTS[point]}
        onClose={() => {
          real.closes++;
          real.set!(null);
        }}
      >
        <PopoverRow label="Done" value={point ?? 0} />
      </AnchoredPopover>
    </div>
  );
}
type AReal = { user: User; real: { set?: (p: number | null) => void; closes: number } };
async function acheck(m: AModel, r: AReal) {
  await eventually(() => {
    const d = screen.queryByRole("dialog");
    expect(!!d).toBe(m.point !== null);
    acov.invariant("readout_iff_anchor");
    if (m.point !== null) {
      expect(d!.textContent).toContain(POINTS[m.point]);
      acov.invariant("readout_matches_point");
      expect(document.activeElement).toBe(screen.getByRole("button", { name: POINTS[m.point] }));
      acov.invariant("focus_stays_on_point");
    }
    expect(r.real.closes).toBe(m.closes);
    acov.invariant("on_close_calls");
    expect(layerOpen()).toBe(false);
    acov.invariant("not_a_layer");
  });
}
type ACmd = fc.AsyncCommand<AModel, AReal>;
const acmd = (name: string, label: string, when: (m: Readonly<AModel>) => boolean, run: (m: AModel, r: AReal) => Promise<void>): ACmd => ({
  check: when,
  async run(m, r) {
    const from = m.point === null ? "closed" : "open";
    await run(m, r);
    await settle();
    acov.transition(from, name, m.point === null ? "closed" : "open");
    await acheck(m, r);
  },
  toString: () => label,
});
const acmds = [
  fc.nat({ max: POINTS.length - 1 }).map((i) =>
    acmd("point", `point(${POINTS[i]})`, () => true, async (m, r) => {
      m.point = i;
      act(() => screen.getByRole("button", { name: POINTS[i] }).focus());
      act(() => r.real.set!(i));
    }),
  ),
  fc.constant(
    acmd("clear", "clear", (m) => m.point !== null, async (m, r) => {
      m.point = null;
      act(() => r.real.set!(null));
    }),
  ),
  fc.constant(
    acmd("escape", "Esc", (m) => m.point !== null, async (m) => {
      Object.assign(m, { point: null, closes: m.closes + 1 });
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    }),
  ),
];

describe("AnchoredPopover model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, acmds, { maxCommands: 15 }), async (seq) => {
          acov.sequence();
          const real = { closes: 0 } as AReal["real"];
          const { user } = mount(<AHarness real={real} />);
          const m: AModel = { point: null, closes: 0 };
          acov.state("closed");
          await fc.asyncModelRun(() => ({ model: m, real: { user, real } }), seq);
          await settle();
        }),
        config,
        COMMAND,
      );
      finish(acov, config);
    },
    timeoutFor(config),
  );
});
