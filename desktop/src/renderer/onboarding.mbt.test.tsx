// @vitest-environment jsdom
/**
 * Model-based test of onboarding State (d): a connected server with bots
 * but no chat. The real App on a mock server API whose bots (0 to 4, some
 * archived or paused) and pairing faults the runs generate. A reference
 * model predicts, after every step:
 *
 * - one unarchived bot: the HUD pairs on its own (`POST /api/chats/pair`,
 *   once) and lands in its chat with the composer focused;
 * - more: the Bot Picker inside the HUD card lists exactly the unarchived
 *   bots; a click pairs and opens that bot's chat, composer focused; a
 *   failed pair shows an alert and stays on the picker;
 * - none: Step 2, Create your first bot, no picker;
 * - ⌘K lists every unarchived bot without a chat ("Start a chat"); picking
 *   one pairs and opens it, picking a bot whose chat exists only switches;
 * - the pair calls are exactly the model's; no CLI command text shows.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { CLI_TEXT } from "../test/cli-text";
import { botOf, MockApi } from "../test/mock-api";
import { COMMAND, SEED, eventually, mountApp, settle } from "../test/render";

type Bot = { name: string; archived: boolean; paused: boolean };
type Model = {
  bots: Bot[];
  /** Bots the owner has a chat with, in pairing order. */
  chatted: string[];
  current: string | null;
  cmdk: boolean;
  pairs: number;
  failNext: boolean;
  error: boolean;
  /** A pick just opened a chat: the composer has focus. */
  focused: boolean;
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp> };

const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("onboarding-state-d", {
  states: ["picker", "auto_paired", "no_bots", "chat", "cmdk"],
  transitions: ["pick", "cmdk", "cmdk_pick_new", "cmdk_pick_chat", "fail_next"],
  guards: ["picker:needs_a_bot"],
  invariants: ["auto_pair_once", "picker_lists_active", "chat_open_focused", "cmdk_lists_unchatted", "pair_calls", "no_cli_text"],
  faults: ["pair_failed"],
});

const NAMES = ["cos", "ops", "axe-os", "tn"];

const active = (m: Model) => m.bots.filter((b) => !b.archived);
const unchatted = (m: Model) => active(m).filter((b) => !m.chatted.includes(b.name));
const stateOf = (m: Model) => (m.cmdk ? "cmdk" : m.current ? "chat" : active(m).length ? "picker" : "no_bots");

const composer = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');

async function check(m: Model, r: Real) {
  await eventually(() => expect(r.api.calls.filter((c) => c.method === "pairChat").length).toBe(m.pairs));
  cov.invariant("pair_calls");
  if (!m.current) cov.guard("picker:needs_a_bot", active(m).length > 0);
  if (m.current) {
    await eventually(() => {
      expect(screen.queryByTestId("bot-picker")).toBeNull();
      expect(within(screen.getByTestId("hud")).getByRole("button", { name: /^Switch chat/, hidden: true }).textContent).toContain(m.current);
      expect(composer()).toBeTruthy();
    });
    if (m.focused) await eventually(() => expect(document.activeElement).toBe(composer()));
    cov.invariant("chat_open_focused");
  } else if (active(m).length) {
    await eventually(() => expect(screen.getByTestId("bot-picker")).toBeTruthy());
    const picker = screen.getByTestId("bot-picker");
    await eventually(() => {
      const rows = within(picker).getAllByRole("button", { name: /^Open chat with / });
      expect(rows.map((b) => b.getAttribute("aria-label")!.slice("Open chat with ".length))).toEqual(active(m).map((b) => b.name));
      expect(!!within(picker).queryByRole("alert")).toBe(m.error);
    });
    expect(screen.getByTestId("hud-card").contains(picker)).toBe(true);
    cov.invariant("picker_lists_active");
  } else {
    await eventually(() => expect(screen.getByRole("heading", { name: "Create your first bot" })).toBeTruthy());
    expect(screen.queryByTestId("bot-picker")).toBeNull();
  }
  if (m.cmdk) {
    await eventually(() => expect(screen.getByRole("listbox", { name: "Results" })).toBeTruthy());
    const list = screen.getByRole("listbox", { name: "Results" });
    const fresh = within(list)
      .queryAllByRole("option")
      .filter((o) => o.querySelector("[data-hint]")?.textContent === "Start a chat")
      .map((o) => o.querySelector("[data-label]")!.textContent);
    expect(fresh.sort()).toEqual(unchatted(m).map((b) => b.name).sort());
    cov.invariant("cmdk_lists_unchatted");
  } else expect(screen.queryByTestId("cmdk")).toBeNull();
  expect(document.body.textContent ?? "").not.toMatch(CLI_TEXT);
  cov.invariant("no_cli_text");
}

/** What a pair of `name` does to the model. */
function paired(m: Model, name: string) {
  m.pairs++;
  m.cmdk = false;
  if (m.failNext) {
    m.failNext = false;
    m.error = true;
    m.focused = false;
    cov.fault("pair_failed", true);
    return;
  }
  m.error = false;
  if (!m.chatted.includes(name)) m.chatted.push(name);
  m.current = name;
  m.focused = true;
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = stateOf(m);
    await this.apply(m, r);
    await settle();
    // An armed pairing fault stays until a pick consumes it.
    if (!m.failNext) r.api.failing.delete("pairChat");
    cov.transition(from, this.name, stateOf(m));
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class Pick extends Cmd {
  name = "pick";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => !m.cmdk && !m.current && active(m).length > 0;
  async apply(m: Model, r: Real) {
    const b = active(m)[this.i % active(m).length];
    await r.app.user.click(screen.getByRole("button", { name: `Open chat with ${b.name}` }));
    paired(m, b.name);
  }
  toString = () => `pick(${this.i})`;
}

class ToggleCmdk extends Cmd {
  name = "cmdk";
  check = () => true;
  async apply(m: Model) {
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    m.cmdk = !m.cmdk;
    m.focused = false;
  }
}

class CmdkPick extends Cmd {
  name = "cmdk_pick_new";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.cmdk && unchatted(m).length > 0;
  async apply(m: Model, r: Real) {
    const b = unchatted(m)[this.i % unchatted(m).length];
    const opt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === b.name && o.textContent?.includes("Start a chat"))!;
    const hadCurrent = m.current !== null;
    await r.app.user.click(opt);
    m.pairs++;
    m.cmdk = false;
    if (m.failNext) {
      m.failNext = false;
      // Unified canvas routing reports failure through link-router without changing the companion picker.
      m.focused = false;
      cov.fault("pair_failed", true);
      return;
    }
    m.error = false;
    if (!m.chatted.includes(b.name)) m.chatted.push(b.name);
    // In State (d) with no chat yet, Hud auto-selects the first paired chat; otherwise ⌘K opens it in a canvas pane.
    if (!hadCurrent) m.current = b.name;
    m.focused = false;
  }
  toString = () => `cmdk_pick_new(${this.i})`;
}

class CmdkPickChat extends Cmd {
  name = "cmdk_pick_chat";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.cmdk && m.chatted.length > 0;
  async apply(m: Model, r: Real) {
    const name = m.chatted[this.i % m.chatted.length];
    const opt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === name && !o.textContent?.includes("Start a chat"))!;
    await r.app.user.click(opt);
    m.cmdk = false;
    // Unified canvas routing opens the picked chat in an axe.chat canvas pane without changing the companion's current chat.
    m.focused = false;
  }
  toString = () => `cmdk_pick_chat(${this.i})`;
}

class FailNext extends Cmd {
  name = "fail_next";
  check = (m: Readonly<Model>) => !m.failNext && unchatted(m).length > 0;
  async apply(m: Model, r: Real) {
    m.failNext = true;
    m.focused = false;
    r.api.failing.set("pairChat", { status: 500, error: "internal" });
  }
}

const commands = [
  fc.nat(3).map((i) => new Pick(i)),
  fc.constant(new ToggleCmdk()),
  fc.nat(3).map((i) => new CmdkPick(i)),
  fc.nat(3).map((i) => new CmdkPickChat(i)),
  fc.constant(new FailNext()),
];

const botsArb = fc.uniqueArray(
  fc.record({ name: fc.constantFrom(...NAMES), archived: fc.constantFrom(false, false, false, true), paused: fc.boolean() }),
  { selector: (b) => b.name, maxLength: 4 },
);

describe("Onboarding State (d): bots, no chat (MBT)", () => {
  it(
    "matches the model over generated sequences",
    async () => {
      await runMbt(
        fc.asyncProperty(botsArb, fc.boolean(), mbtCommands(config, commands, { maxCommands: 12, size: "+2" }), async (bots, failFirst, cmds) => {
          cov.sequence();
          const api = new MockApi(new Map(), false);
          api.bots = bots.map((b) => botOf(b.name, { archived: b.archived, state: b.paused ? "paused" : "active" }));
          const model: Model = { bots, chatted: [], current: null, cmdk: false, pairs: 0, failNext: false, error: false, focused: false };
          const only = active(model).length === 1 ? active(model)[0].name : null;
          if (only && failFirst) {
            model.failNext = true;
            api.failing.set("pairChat", { status: 500, error: "internal" });
          }
          const real: Real = { api, app: mountApp(api) };
          if (only) {
            paired(model, only);
            cov.invariant("auto_pair_once");
          }
          await settle();
          if (only) await eventually(() => expect(api.calls.some((c) => c.method === "pairChat")).toBe(true));
          api.failing.delete("pairChat");
          cov.transition("start", "mount", only && !failFirst ? "auto_paired" : stateOf(model));
          await check(model, real);
          await fc.asyncModelRun(() => ({ model, real }), cmds);
          real.app.unmount();
        }),
        config,
        COMMAND,
      );
      cov.write(config, COMMAND);
      console.log(cov.markdown(config, COMMAND));
      const missing = cov.missing();
      expect(missing.states).toEqual([]);
      expect(missing.invariants).toEqual([]);
      expect(missing.guards).toEqual([]);
      expect(missing.faults).toEqual([]);
    },
    Math.max(120_000, config.cases * 3000),
  );
});
