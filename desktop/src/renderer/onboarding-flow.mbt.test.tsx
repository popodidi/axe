// @vitest-environment jsdom
/**
 * Model-based test of the whole first-run onboarding state machine, from a
 * connected server with no chat to the first live chat: States (a) this
 * Mac, node starting; (b) a remote server, no node online; (c1) a node, no
 * ready runtime; (c2) a ready runtime, no bot: Step 2, Create your first
 * bot; and (d) bots, no chat. The real App on a mock server; the runs
 * generate the profile, nodes, runtimes (none, unfinished, one or more
 * ready), archived bots whose names are taken, live bots, then the user's
 * and the server's moves, with app restarts anywhere. A reference model
 * predicts, after every step:
 *
 * - the shown state, derived from live server state only, so a restart
 *   resumes where the server is (the form starts over, nothing is lost on
 *   the server); the step strip; no node picker anywhere;
 * - Step 2: the name is pre-filled `cos` and checked as typed
 *   (`botNameProblem`); the one ready runtime is a read-only badge, a
 *   dropdown of exactly the ready ones only with more than one; the role is
 *   optional;
 * - Create & Start Chatting: exactly one `POST /api/bots` (the typed name,
 *   the chosen runtime, the trimmed role, no node), then one `POST
 *   /api/chats/pair` with that bot, then the live chat with the composer
 *   focused;
 * - a taken name (409, or 400 "already exists" from today's servers) shows
 *   on the name field and keeps every input; a node gone offline shows the
 *   waiting gate again, a failed create offers Retry; a failed pair leaves
 *   the new bot in the Bot Picker with the error;
 * - (d): one bot pairs on its own once, more show the picker;
 * - the call counts are the model's; no CLI command text shows.
 */
import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { botNameProblem } from "../shared/api-types";
import { ONBOARDING_POLL_MS } from "./hub-client";
import { CLI_TEXT } from "../test/cli-text";
import { botOf, HARNESSES, MockApi, runtimeOf } from "../test/mock-api";
import { COMMAND, SEED, eventually, mountApp, settle } from "../test/render";

type Stage = "a" | "b" | "c1" | "c2" | "d" | "chat";
type Rt = { name: string; harness: string; ready: boolean };
type Model = {
  local: boolean;
  online: boolean;
  runtimes: Rt[];
  /** Bots on the server, archived ones included (their names are taken). */
  bots: { name: string; archived: boolean }[];
  /** The bot whose chat is open; once set, the chat stays across restarts. */
  chat: string | null;
  /** Step 2's form, as typed (it starts over on every new mount). */
  name: string;
  role: string;
  picked: string | null;
  taken: string | null;
  /** The create error shown: Retry (offline), or none. */
  error: "offline" | null;
  pairError: boolean;
  /** The chat was just opened by a create or a pick: the composer has focus. */
  focused: boolean;
  creates: number;
  pairs: number;
  failCreate: boolean;
  failPair: boolean;
  takenStatus: number;
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp> };

const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("onboarding-flow", {
  states: ["a", "b", "c1", "c2", "d", "chat"],
  transitions: ["node_online", "node_offline", "runtime_ready", "type_name", "type_role", "pick_runtime", "create", "retry", "node_drops", "arm_create", "arm_pair", "pick_bot", "restart"],
  guards: ["create:valid_name"],
  invariants: ["stage", "strip", "no_node_picker", "prefilled_cos", "runtime_badge_or_dropdown", "create_then_pair", "chat_focused", "inputs_kept", "calls", "no_cli_text"],
  faults: ["name_taken_409", "name_taken_400", "node_offline", "create_failed", "pair_failed"],
});

const DISPLAY = Object.fromEntries(HARNESSES.map((h) => [h.harness, h.display]));
const NAMES = ["cos", "ops", "ops-2", "Bad_Name", ""];

const active = (m: Model) => m.bots.filter((b) => !b.archived);
const ready = (m: Model) => m.runtimes.filter((r) => r.ready);
const chosen = (m: Model) => ready(m).find((r) => r.name === m.picked) ?? ready(m)[0];
const problem = (m: Model) => botNameProblem(m.name) ?? (m.taken === m.name ? `A bot named ${m.name} already exists. Pick another name.` : null);

function stageOf(m: Model): Stage {
  if (m.chat) return "chat";
  if (active(m).length > 0) return "d";
  if (!m.online) return m.local ? "a" : "b";
  return ready(m).length ? "c2" : "c1";
}

/** Step 2's form starts over (a new mount of the step). */
function freshForm(m: Model) {
  m.name = "cos";
  m.role = "";
  m.picked = null;
  m.taken = null;
  m.error = null;
}

/** What the HUD does on its own: one bot with no chat pairs, once. */
function autoPair(m: Model) {
  if (m.chat || active(m).length !== 1) return;
  pair(m, active(m)[0].name, false);
}

function pair(m: Model, name: string, focus: boolean) {
  m.pairs++;
  if (m.failPair) {
    m.failPair = false;
    m.pairError = true;
    cov.fault("pair_failed", true);
    return;
  }
  m.pairError = false;
  m.chat = name;
  m.focused = focus;
}

const card = () => screen.getByTestId("onboarding");
const title = () => card().querySelector("h2")?.textContent ?? "";
const composer = () => document.querySelector<HTMLTextAreaElement>('[data-pane="primary"] textarea[data-composer="primary"]');
const createButton = () => within(card()).getByRole("button", { name: /^(Create & Start Chatting|Retry)$/ }) as HTMLButtonElement;

/** The poll timers, advanced by one 3 s period. */
async function poll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ONBOARDING_POLL_MS);
  });
  await settle();
}

async function check(m: Model, r: Real) {
  const stage = stageOf(m);
  await eventually(() => {
    switch (stage) {
      case "a":
      case "b":
        expect(screen.getByTestId("waiting-for-node").dataset.where).toBe(stage === "a" ? "local" : "remote");
        break;
      case "c1":
        expect(title()).toBe("Sign in to a runtime");
        break;
      case "c2":
        expect(title()).toBe("Create your first bot");
        break;
      case "d":
        expect(screen.getByTestId("bot-picker")).toBeTruthy();
        expect(!!within(screen.getByTestId("bot-picker")).queryByRole("alert")).toBe(m.pairError);
        break;
      case "chat":
        expect(screen.queryByTestId("onboarding")).toBeNull();
        expect(screen.getByRole("button", { name: /^Switch chat/, hidden: true }).textContent).toContain(m.chat);
        expect(composer()).toBeTruthy();
        break;
    }
  });
  cov.invariant("stage");
  if (stage === "a" || stage === "b" || stage === "c1" || stage === "c2") {
    const step = stage === "c1" ? "1" : stage === "c2" ? "2" : "0";
    expect(card().dataset.step).toBe(step);
    cov.invariant("strip");
    // Desktop never asks which node: no node control of any kind.
    const controls = within(card()).queryAllByRole("combobox").concat(within(card()).queryAllByRole("radio"));
    for (const c of controls) expect(c.getAttribute("aria-label") ?? c.closest("label")?.textContent ?? "").not.toMatch(/node/i);
    expect(within(card()).queryByLabelText(/node/i)).toBeNull();
    cov.invariant("no_node_picker");
  }
  if (stage === "c2") {
    const name = within(card()).getByLabelText("Name") as HTMLInputElement;
    expect(name.value).toBe(m.name);
    if (m.name === "cos" && m.creates === 0) cov.invariant("prefilled_cos");
    expect((within(card()).getByLabelText("Role (optional)") as HTMLInputElement).value).toBe(m.role);
    const p = problem(m);
    expect(screen.queryByTestId("name-problem")?.textContent ?? null).toBe(p);
    const rt = chosen(m)!;
    if (ready(m).length > 1) {
      const select = within(card()).getByRole("combobox", { name: "Runtime" });
      expect(select.dataset.value).toBe(rt.name);
      await r.app.user.click(select);
      const list = await screen.findByRole("listbox");
      expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(ready(m).map((x) => `${DISPLAY[x.harness]} · ${x.name}`));
      await r.app.user.click(select);
      await eventually(() => expect(screen.queryByRole("listbox")).toBeNull());
      expect(screen.queryByTestId("runtime-badge")).toBeNull();
    } else {
      expect(screen.getByTestId("runtime-badge").textContent).toBe(`${DISPLAY[rt.harness]} ${rt.name}`);
      expect(within(card()).queryByRole("combobox")).toBeNull();
    }
    cov.invariant("runtime_badge_or_dropdown");
    await eventually(() => {
      expect(createButton().textContent).toBe(m.error === "offline" ? "Retry" : "Create & Start Chatting");
      expect(createButton().disabled).toBe(!!p);
      expect(!!within(card()).queryByRole("alert")).toBe(m.error !== null);
    });
  }
  if (stage === "chat" && m.focused) {
    await eventually(() => expect(document.activeElement).toBe(composer()));
    cov.invariant("chat_focused");
  }
  const calls = r.api.calls.filter((c) => c.method === "createBot" || c.method === "pairChat");
  expect(calls.filter((c) => c.method === "createBot").length).toBe(m.creates);
  expect(calls.filter((c) => c.method === "pairChat").length).toBe(m.pairs);
  cov.invariant("calls");
  expect(document.body.textContent ?? "").not.toMatch(CLI_TEXT);
  cov.invariant("no_cli_text");
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = stageOf(m);
    await this.apply(m, r);
    await settle();
    const to = stageOf(m);
    // Leaving Step 2 drops its form; it starts over when it shows again.
    if (from === "c2" && to !== "c2") freshForm(m);
    cov.transition(from, this.name, to);
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class NodeOnline extends Cmd {
  name = "node_online";
  check = (m: Readonly<Model>) => !m.online && !m.chat;
  async apply(m: Model, r: Real) {
    r.api.nodes = [{ name: "mac", state: "active", connected: true }];
    await poll();
    m.online = true;
  }
}

class NodeOffline extends Cmd {
  name = "node_offline";
  check = (m: Readonly<Model>) => m.online && !m.chat && active(m).length === 0;
  async apply(m: Model, r: Real) {
    r.api.nodes = [{ name: "mac", state: "active", connected: false }];
    await poll();
    m.online = false;
  }
}

/** A runtime finishes signing in (here or in the Portal), or another one does. */
class RuntimeReady extends Cmd {
  name = "runtime_ready";
  check = (m: Readonly<Model>) => m.online && !m.chat && active(m).length === 0 && m.runtimes.length < 3;
  async apply(m: Model, r: Real) {
    const pending = m.runtimes.find((x) => !x.ready);
    if (pending) pending.ready = true;
    else {
      const harness = ["codex", "antigravity", "opencode"].find((h) => !m.runtimes.some((x) => x.harness === h))!;
      m.runtimes.push({ name: `${harness}-1`, harness, ready: true });
    }
    r.api.runtimes = m.runtimes.map((x) => runtimeOf(x.harness, x.name, x.ready));
    await poll();
  }
}

class TypeName extends Cmd {
  name = "type_name";
  constructor(readonly value: string) {
    super();
  }
  check = (m: Readonly<Model>) => stageOf(m) === "c2";
  async apply(m: Model, r: Real) {
    const el = within(card()).getByLabelText("Name");
    await r.app.user.clear(el);
    if (this.value) await r.app.user.type(el, this.value);
    m.name = this.value;
  }
  toString = () => `type_name(${JSON.stringify(this.value)})`;
}

class TypeRole extends Cmd {
  name = "type_role";
  constructor(readonly value: string) {
    super();
  }
  check = (m: Readonly<Model>) => stageOf(m) === "c2";
  async apply(m: Model, r: Real) {
    const el = within(card()).getByLabelText("Role (optional)");
    await r.app.user.clear(el);
    if (this.value) await r.app.user.type(el, this.value);
    m.role = this.value;
  }
  toString = () => `type_role(${JSON.stringify(this.value)})`;
}

class PickRuntime extends Cmd {
  name = "pick_runtime";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => stageOf(m) === "c2" && ready(m).length > 1;
  async apply(m: Model, r: Real) {
    const rt = ready(m)[this.i % ready(m).length];
    await r.app.user.click(within(card()).getByRole("combobox", { name: "Runtime" }));
    await r.app.user.click(within(await screen.findByRole("listbox")).getByRole("option", { name: `${DISPLAY[rt.harness]} · ${rt.name}` }));
    m.picked = rt.name;
  }
  toString = () => `pick_runtime(${this.i})`;
}

/** Create & Start Chatting (or Retry), as the model predicts it ends. */
async function create(m: Model, r: Real, label: string) {
  const valid = !problem(m);
  cov.guard("create:valid_name", valid);
  if (!valid) {
    expect(createButton().disabled).toBe(true);
    return;
  }
  const before = r.api.calls.length;
  const agent = chosen(m)!.name;
  await r.app.user.click(within(card()).getByRole("button", { name: label }));
  m.creates++;
  const taken = m.bots.some((b) => b.name === m.name);
  if (m.failCreate) {
    m.failCreate = false;
    m.error = "offline";
    cov.fault("create_failed", true);
    return;
  }
  if (!m.online) {
    // The server refused (no node reported): the gate shows again on the
    // next read of the nodes.
    m.error = "offline";
    cov.fault("node_offline", true);
    return;
  }
  if (taken) {
    m.taken = m.name;
    m.error = null;
    cov.fault(m.takenStatus === 409 ? "name_taken_409" : "name_taken_400", true);
    cov.invariant("inputs_kept");
    return;
  }
  m.error = null;
  m.bots.push({ name: m.name, archived: false });
  expect(r.api.created.at(-1)).toEqual({ name: m.name, agent, identity: m.role.trim() });
  pair(m, m.name, true);
  // Create, then pair with that bot: in that order, nothing else between.
  await eventually(() => expect(r.api.calls.slice(before).filter((c) => c.method === "pairChat").length).toBe(1));
  const seq = r.api.calls.slice(before).filter((c) => c.method === "createBot" || c.method === "pairChat");
  expect(seq.map((c) => c.method)).toEqual(["createBot", "pairChat"]);
  expect(seq[1].args).toEqual([m.name]);
  cov.invariant("create_then_pair");
}

class Create extends Cmd {
  name = "create";
  check = (m: Readonly<Model>) => stageOf(m) === "c2" && m.error === null;
  async apply(m: Model, r: Real) {
    await create(m, r, "Create & Start Chatting");
  }
}

class Retry extends Cmd {
  name = "retry";
  check = (m: Readonly<Model>) => stageOf(m) === "c2" && m.error === "offline";
  async apply(m: Model, r: Real) {
    await create(m, r, "Retry");
  }
}

/** The node goes away before Desktop's next read: the create meets it. */
class NodeDrops extends Cmd {
  name = "node_drops";
  check = (m: Readonly<Model>) => stageOf(m) === "c2" && !m.failCreate && !problem(m);
  async apply(m: Model, r: Real) {
    r.api.nodes = [{ name: "mac", state: "active", connected: false }];
    m.online = false;
    await create(m, r, m.error === "offline" ? "Retry" : "Create & Start Chatting");
  }
}

class ArmCreate extends Cmd {
  name = "arm_create";
  check = (m: Readonly<Model>) => stageOf(m) === "c2" && !m.failCreate;
  async apply(m: Model, r: Real) {
    r.api.failing.set("createBot", { status: 503, error: "the node did not answer" });
    m.failCreate = true;
  }
}

class ArmPair extends Cmd {
  name = "arm_pair";
  check = (m: Readonly<Model>) => !m.failPair && !m.chat && (stageOf(m) === "c2" || active(m).length > 1);
  async apply(m: Model, r: Real) {
    r.api.failing.set("pairChat", { status: 500, error: "internal" });
    m.failPair = true;
  }
}

class PickBot extends Cmd {
  name = "pick_bot";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => stageOf(m) === "d";
  async apply(m: Model, r: Real) {
    const b = active(m)[this.i % active(m).length];
    await r.app.user.click(screen.getByRole("button", { name: `Open chat with ${b.name}` }));
    pair(m, b.name, true);
  }
  toString = () => `pick_bot(${this.i})`;
}

/** Quit and reopen Desktop: everything comes back from the server. */
class Restart extends Cmd {
  name = "restart";
  check = () => true;
  async apply(m: Model, r: Real) {
    r.app.unmount();
    r.app = mountApp(r.api);
    await settle();
    freshForm(m);
    m.pairError = false;
    m.focused = false;
    autoPair(m);
    if (m.chat) m.focused = false;
  }
}

/** Of its generated candidates, the `n`-th that applies now. */
class Step implements fc.AsyncCommand<Model, Real> {
  private chosen: Cmd | null = null;
  constructor(
    readonly n: number,
    readonly options: Cmd[],
  ) {}
  check = (m: Readonly<Model>) => this.options.some((c) => c.check(m));
  async run(m: Model, r: Real) {
    const valid = this.options.filter((c) => c.check(m));
    this.chosen = valid[this.n % valid.length];
    await this.chosen.run(m, r);
    // A fault the step consumed is gone from the server too.
    if (!m.failCreate) r.api.failing.delete("createBot");
    if (!m.failPair) r.api.failing.delete("pairChat");
  }
  toString = () => this.chosen?.toString() ?? "step";
}

const options = [
  fc.constant(new NodeOnline()),
  fc.constant(new NodeOffline()),
  fc.constant(new RuntimeReady()),
  fc.constantFrom(...NAMES).map((v) => new TypeName(v)),
  fc.constantFrom("", "Chief of staff", "  Runs the week  ").map((v) => new TypeRole(v)),
  fc.nat(3).map((i) => new PickRuntime(i)),
  fc.constant(new Create()),
  fc.constant(new Retry()),
  fc.constant(new NodeDrops()),
  fc.constant(new ArmCreate()),
  fc.constant(new ArmPair()),
  fc.nat(3).map((i) => new PickBot(i)),
  fc.constant(new Restart()),
  // Progress moves twice over: sequences reach the chat often.
  fc.constant(new Create()),
  fc.constant(new NodeOnline()),
  fc.constant(new RuntimeReady()),
] as fc.Arbitrary<Cmd>[];
const commands = [fc.tuple(fc.nat(10_000), fc.tuple(...options)).map(([n, opts]) => new Step(n, opts))];

const setupArb = fc.record({
  local: fc.boolean(),
  online: fc.boolean(),
  runtimes: fc.constantFrom("none", "unfinished", "ready", "two_ready"),
  archived: fc.subarray(["cos", "ops"]),
  live: fc.constantFrom(0, 0, 0, 1, 2),
  takenStatus: fc.constantFrom(400, 409),
});

describe("Onboarding: the full state machine, States (a) to (d), restarts included (MBT)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it(
    "matches the model over generated sequences",
    async () => {
      await runMbt(
        fc.asyncProperty(setupArb, mbtCommands(config, commands, { maxCommands: 16, size: "+2" }), async (setup, cmds) => {
          cov.sequence();
          const api = new MockApi(new Map(), false);
          if (!setup.local)
            api.setProfiles({
              profiles: [{ id: "remote", name: "axe.example.com", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} }],
              activation: { activeId: "remote", phase: "ready", server: "remote", node: "off" },
            });
          api.nodes = setup.online ? [{ name: "mac", state: "active", connected: true }] : [];
          const runtimes: Rt[] =
            setup.runtimes === "none"
              ? []
              : setup.runtimes === "two_ready"
                ? [
                    { name: "claude-1", harness: "claude", ready: true },
                    { name: "codex-1", harness: "codex", ready: true },
                  ]
                : [{ name: "claude-1", harness: "claude", ready: setup.runtimes === "ready" }];
          api.runtimes = runtimes.map((x) => runtimeOf(x.harness, x.name, x.ready));
          const bots = [...setup.archived.map((name) => ({ name, archived: true })), ...["tn", "axe-os"].slice(0, setup.live).map((name) => ({ name, archived: false }))];
          api.bots = bots.map((b) => botOf(b.name, { archived: b.archived }));
          api.nameTakenStatus = setup.takenStatus;
          const model: Model = {
            local: setup.local,
            online: setup.online,
            runtimes,
            bots,
            chat: null,
            name: "cos",
            role: "",
            picked: null,
            taken: null,
            error: null,
            pairError: false,
            focused: false,
            creates: 0,
            pairs: 0,
            failCreate: false,
            failPair: false,
            takenStatus: setup.takenStatus,
          };
          autoPair(model);
          const real: Real = { api, app: mountApp(api) };
          await settle();
          cov.transition("start", "mount", stageOf(model));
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
      expect(missing.transitions).toEqual([]);
      expect(missing.invariants).toEqual([]);
      expect(missing.guards).toEqual([]);
      expect(missing.faults).toEqual([]);
    },
    Math.max(240_000, config.cases * 5000),
  );
});
