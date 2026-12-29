// @vitest-environment jsdom
/**
 * Model-based test of a message's ref dock with 7 refs (task, routine, blob,
 * doc, bot, chat, goal): four chips and "+3 more" until expanded; a hover of
 * 400ms or more opens that chip's preview (less does not), leaving or Esc
 * closes it; a click opens exactly that ref; a missing ref never opens.
 */
import { act, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, eventually, finish, mount, settle, SEED, timeoutFor } from "../test/dom";
import { RefDock } from "./ref-chip";
import { RESOLVED } from "../test/refs";
import { refView } from "@axe-os/client-core";

type User = ReturnType<typeof mount>["user"];
const config = mbtConfig({ seed: SEED });
// Hovers wait real time for the delay: a fifth of the cases, 30 or more.
const cases = { ...config, cases: Math.max(30, Math.ceil(config.cases / 5)) };

const REFS = ["task:3675", "routine:14", "doc:team/brand.md", "bot:cos", "chat:3", "goal:grow", "task:9999"];
const VIEWS = REFS.map((r) => refView(r, RESOLVED[r], Date.parse("2026-12-16T10:00:00Z")));
const MAX = 4;

type Model = { expanded: boolean; hovered: number | null; preview: number | null; opened: string[] };
const cov = new Coverage("RefDock", {
  states: ["collapsed", "expanded", "previewing"],
  transitions: ["more", "hover", "leave", "escape", "click"],
  guards: ["hover:after_delay", "click:missing"],
  invariants: ["visible_chips", "more_expanded", "preview_iff_open", "preview_names_ref", "opened_log"],
});
const stateOf = (m: Model) => (m.preview !== null ? "previewing" : m.expanded ? "expanded" : "collapsed");
const chips = () => [...document.querySelectorAll<HTMLButtonElement>("button[data-kind]")];
const chip = (i: number) => chips()[i]!;
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

function Harness({ log }: { log: string[] }) {
  const [, force] = useState(0);
  return (
    <RefDock
      views={VIEWS}
      onOpen={(r) => {
        log.push(r);
        force((n) => n + 1);
      }}
      openHint={() => "Open ↗"}
    />
  );
}

async function check(m: Model, log: string[]) {
  await eventually(() => {
    expect(chips().map((c) => c.getAttribute("aria-label")!.split(/[ ,]/)[0])).toEqual(REFS.slice(0, m.expanded ? REFS.length : MAX));
    cov.invariant("visible_chips");
    const more = screen.getByRole("button", { name: m.expanded ? "Show less" : `+${REFS.length - MAX} more` });
    expect(more.getAttribute("aria-expanded")).toBe(String(m.expanded));
    cov.invariant("more_expanded");
    const p = screen.queryByRole("dialog");
    expect(!!p).toBe(m.preview !== null);
    cov.invariant("preview_iff_open");
    if (p) expect(p.getAttribute("aria-label")).toBe(`Preview of ${REFS[m.preview!]}`);
    cov.invariant("preview_names_ref");
    expect(log).toEqual(m.opened);
    cov.invariant("opened_log");
  });
}

type Cmd = fc.AsyncCommand<Model, { user: User; log: string[] }>;
const cmd = (name: string, label: string, when: (m: Readonly<Model>) => boolean, run: (m: Model, u: User) => Promise<void>): Cmd => ({
  check: when,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r.user);
    await settle();
    cov.transition(from, name, stateOf(m));
    await check(m, r.log);
  },
  toString: () => label,
});

/** Moves the pointer off a hovered chip and lets its preview close. */
async function leave(m: Model, u: User) {
  if (m.hovered !== null) await u.unhover(chip(m.hovered));
  Object.assign(m, { hovered: null, preview: null });
  await wait(250);
}

const visible = (m: Readonly<Model>) => (m.expanded ? REFS.length : MAX);
const cmds = [
  fc.constant(
    cmd("more", "more", () => true, async (m, u) => {
      await leave(m, u);
      m.expanded = !m.expanded;
      await u.click(screen.getByRole("button", { name: /more|Show less/ }));
      await wait(250);
    }),
  ),
  fc.tuple(fc.nat(REFS.length - 1), fc.constantFrom(150, 450)).map(([i, ms]) =>
    cmd("hover", `hover(${i}, ${ms}ms)`, (m) => i < visible(m), async (m, u) => {
      await leave(m, u);
      const after = ms >= 400;
      cov.guard("hover:after_delay", after);
      const found = VIEWS[i]!.status === "found";
      await u.hover(chip(i));
      await wait(ms);
      Object.assign(m, { hovered: i, preview: after && found ? i : null });
    }),
  ),
  fc.constant(
    cmd("leave", "leave", (m) => m.hovered !== null, async (m, u) => {
      await leave(m, u);
    }),
  ),
  // Esc closes an open preview. With none open it first opens chip i's
  // (a 450ms hover of a found ref), so the transition is reached on every
  // seed instead of only right after a long hover.
  fc.nat(REFS.length - 1).map((i) =>
    cmd(
      "escape",
      `Esc(${i})`,
      (m) => m.preview !== null || (i < visible(m) && VIEWS[i]!.status === "found"),
      async (m, u) => {
        if (m.preview === null) {
          await leave(m, u);
          await u.hover(chip(i));
          await wait(450);
          Object.assign(m, { hovered: i, preview: i });
          await eventually(() => expect(screen.getByRole("dialog").getAttribute("aria-label")).toBe(`Preview of ${REFS[i]}`));
        }
        m.preview = null;
        await u.keyboard("{Escape}");
      },
    ),
  ),
  fc.nat(REFS.length - 1).map((i) =>
    cmd("click", `click(${i})`, (m) => i < visible(m), async (m, u) => {
      await leave(m, u);
      const missing = VIEWS[i]!.status === "missing";
      cov.guard("click:missing", missing);
      if (!missing) m.opened.push(REFS[i]!);
      await u.click(chip(i));
      // The click hovered and focused it: move off and away so no preview
      // is left open (a focused trigger opens its preview too).
      await u.unhover(chip(i));
      act(() => chip(i).blur());
      await wait(250);
    }),
  ),
];

describe("RefDock model", () => {
  it(
    `matches the model over ${cases.cases} seeded sequences (seed ${cases.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(cases, cmds, { maxCommands: 20 }), async (seq) => {
          cov.sequence();
          const log: string[] = [];
          const { user } = mount(<Harness log={log} />);
          const m: Model = { expanded: false, hovered: null, preview: null, opened: [] };
          cov.state("collapsed");
          await fc.asyncModelRun(() => ({ model: m, real: { user, log } }), seq);
          await settle();
        }),
        cases,
        COMMAND,
      );
      finish(cov, cases);
    },
    timeoutFor(cases, 8000),
  );
});
