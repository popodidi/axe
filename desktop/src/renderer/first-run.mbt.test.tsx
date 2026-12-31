// @vitest-environment jsdom
/**
 * Model-based test of the first run (components/first-run.tsx): the real App
 * on a mock server whose node signs sealed forms with a real P-256 key and
 * opens what Desktop seals. The runs generate where it happens (over the
 * window for "This Mac", or in the chat card of a remote server without a
 * bot), one or two nodes, what is installed, a runtime from an earlier
 * session and taken bot names; then the user's and the server's moves. A
 * reference model predicts, after every step:
 *
 * - the screen, from one press on an account: wait for the node, install
 *   with progress, sign in (a page to open, a code to paste or to copy, or a
 *   key), then the bot in one short form;
 * - a failed start, install, sign-in or form shows its reason and Try again,
 *   which goes on from there; a refused bot keeps the form, with the reason;
 * - one runtime per account however often it is retried; every call names
 *   the node (several online refuse one that does not);
 * - what is sent is sealed to the node's key: it opens exactly what was
 *   typed, and no value crosses in clear; a forged or expired form sends
 *   nothing;
 * - it ends in the bot's chat, composer focused, the bot under the name that
 *   was typed (a taken one is said and asked again);
 * - no word of the machinery on the way (server, node, runtime, CLI).
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { ProfileView } from "../shared/profiles";
import { CLI_TEXT } from "../test/cli-text";
import { botOf, HARNESSES, MockApi, runtimeOf } from "../test/mock-api";
import { COMMAND, SEED, eventually, mountApp, settle } from "../test/render";

const ACCOUNTS = [
  { harness: "claude-code", name: "Claude" },
  { harness: "codex", name: "ChatGPT" },
  { harness: "antigravity", name: "Google" },
  { harness: "opencode", name: "Another provider" },
] as const;
type Harness = (typeof ACCOUNTS)[number]["harness"];
const nameOf = (h: Harness) => ACCOUNTS.find((a) => a.harness === h)!.name;

type Screen = "connect" | "start_failed" | "no_node" | "elsewhere" | "wait" | "install" | "install_failed" | "signin" | "code" | "device" | "key" | "provider" | "bad_form" | "refused" | "bot" | "bot_failed" | "name_taken" | "chat";
type Model = {
  window: boolean;
  online: boolean;
  screen: Screen;
  missing: string[];
  runtimes: { name: string; harness: string; ready: boolean }[];
  harness: Harness | null;
  byKey: boolean;
  runtime: string | null;
  armed: "ok" | "forged" | "expired";
  probeFails: boolean;
  createFails: boolean;
  typed: boolean;
  /** The bot's name as it is typed. */
  name: string;
  adds: number;
  installs: number;
  logins: number;
  submits: number;
  /** Bots already on the server (archived), whose names are taken. */
  taken: string[];
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp>; nodes: string[] };

const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("first-run", {
  states: ["connect", "start_failed", "no_node", "elsewhere", "wait", "install", "install_failed", "signin", "code", "device", "key", "provider", "bad_form", "refused", "bot", "bot_failed", "name_taken", "chat"],
  transitions: ["node_online", "start_fails", "retry_start", "pick", "progress", "install_done", "retry", "open", "switch_way", "provider", "type", "submit", "browser_done", "back", "elsewhere", "arm_form", "arm_probe", "arm_create", "create"],
  guards: ["submit:valid_value"],
  invariants: ["screen", "one_runtime", "sealed_to_node", "names_the_node", "name_as_typed", "lands_in_chat", "plain_words"],
  faults: ["start_failed", "install_failed", "form_forged", "form_expired", "sign_in_refused", "bot_failed", "name_taken"],
});

const run = () => screen.getByTestId("first-run");
const press = (r: Real, name: string | RegExp) => r.app.user.click(within(run()).getByRole("button", { name }));
const count = (r: Real, method: string) => r.api.calls.filter((c) => c.method === method).length;
const composer = () => document.querySelector('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');

let frame = 0;
async function announce(api: MockApi) {
  await act(async () => api.emit({ type: "topics_changed", seq: ++frame, topics: ["bots", "node", "runtimes"] }));
  await settle();
}

/** The account's runtime is there; its sign-in starts. */
function signIn(m: Model) {
  const h = m.harness!;
  let r = m.runtimes.find((x) => x.harness === h && !x.ready);
  if (!r) {
    const prefix = h === "claude-code" ? "claude" : h;
    let n = 1;
    while (m.runtimes.some((x) => x.name === `${prefix}-${n}`)) n++;
    r = { name: `${prefix}-${n}`, harness: h, ready: false };
    m.runtimes.push(r);
    m.adds++;
  }
  m.runtime = r.name;
  m.typed = false;
  if (h === "opencode") m.screen = "provider";
  else login(m);
}

function login(m: Model) {
  m.logins++;
  m.typed = false;
  // A code typed on the provider's page needs no form, so there is none to forge.
  const armed = m.harness === "codex" && !m.byKey ? "ok" : m.armed;
  m.armed = "ok";
  // A form that does not hold is said at once: its page is not opened.
  m.screen = armed !== "ok" ? "bad_form" : !m.byKey && m.harness !== "opencode" ? "signin" : "key";
  if (m.screen === "bad_form") cov.fault(armed === "forged" ? "form_forged" : "form_expired", true);
}
/** One press on an account, or Try again: as far as it goes by itself. */
function begin(m: Model) {
  if (!m.online) m.screen = "wait";
  else if (m.runtimes.some((r) => r.harness === m.harness && r.ready)) makeBot(m);
  else if (m.missing.includes(m.harness!)) {
    m.installs++;
    m.screen = "install";
  } else signIn(m);
}

function makeBot(m: Model) {
  m.name = "scout";
  m.screen = "bot";
}

function settled(m: Model, ok: boolean) {
  if (ok) {
    m.runtimes.find((x) => x.name === m.runtime)!.ready = true;
    makeBot(m);
  } else {
    // A first sign-in that fails takes the runtime made for it along.
    m.runtimes = m.runtimes.filter((x) => x.name !== m.runtime);
    m.screen = "refused";
    cov.fault("sign_in_refused", true);
  }
}

async function check(m: Model, r: Real) {
  const name = m.harness ? nameOf(m.harness) : "";
  await eventually(() => {
    if (m.screen === "chat") return void expect(screen.queryByTestId("first-run")).toBeNull();
    const title = within(run()).getByRole("heading", { level: 1 }).textContent;
    const step = run().dataset.step;
    const alert = () => within(run()).getByRole("alert").textContent;
    const wait = () => run().querySelector<HTMLElement>("[data-wait]")?.dataset.wait;
    switch (m.screen) {
      case "connect":
        expect(title).toBe("Connect your AI account");
        expect(within(run()).getByRole("button", { name: /^Claude/ })).toHaveProperty("disabled", false);
        break;
      case "start_failed":
        expect(step).toBe("start-failed");
        expect(alert()).toContain("Another program uses the port Axe needs");
        expect(within(run()).getByRole("button", { name: /^Claude/ })).toHaveProperty("disabled", true);
        break;
      case "no_node":
        expect(wait()).toBe("node");
        expect(run().textContent).toContain("No computer is connected to axe.example.com yet");
        break;
      case "elsewhere":
        expect(title).toBe("Use Axe somewhere else");
        break;
      case "wait":
        expect([title, wait()]).toEqual([`Setting up ${name}`, "starting"]);
        break;
      case "install":
        expect([title, wait()]).toEqual([`Setting up ${name}`, "installing"]);
        break;
      case "install_failed":
        expect(alert()).toContain("The download stopped");
        break;
      case "signin":
        expect(title).toBe(`Sign in to ${name}`);
        expect(within(run()).getByRole("button", { name: "Open sign-in page ↗" }).dataset.ready).toBe("true");
        expect(run().querySelector("ol[data-opened]")).toBeNull();
        break;
      case "code":
        expect(title).toBe(`Sign in to ${name}`);
        expect(run().querySelector("ol[data-opened]")).toBeTruthy();
        expect(within(run()).getByLabelText(`Code from ${name}`)).toBeTruthy();
        break;
      case "device":
        expect(title).toBe(`Sign in to ${name}`);
        expect(run().querySelector("ol[data-opened]")).toBeTruthy();
        expect(screen.getByTestId("device-code").textContent).toBe("WDXJ-9K4P");
        break;
      case "key":
        expect(title).toMatch(/API key$/);
        expect(within(run()).getByRole("button", { name: "Connect" })).toBeTruthy();
        break;
      case "provider":
        expect(title).toBe("Use an API key");
        expect(within(run()).getByRole("combobox", { name: "Provider" }).textContent).toContain("Choose a provider");
        break;
      case "bad_form":
        expect(alert()).toContain("could not be verified");
        break;
      case "refused":
        expect(alert()).toContain("That did not work");
        expect(alert()).toContain("invalid credentials");
        break;
      case "bot_failed":
        expect(alert()).toBe(`${m.name} could not be made: bot ${m.name}: try later`);
        break;
      case "name_taken":
        expect(alert()).toBe(`${m.name} is taken. Pick another name.`);
        break;
      case "bot":
        expect(title).toBe("Make your first bot");
        expect(within(run()).getByRole("textbox", { name: "Name" })).toHaveProperty("value", "scout");
        expect(within(run()).queryByRole("alert")).toBeNull();
        break;
    }
  });
  cov.invariant("screen");
  expect(count(r, "addRuntime")).toBe(m.adds);
  expect(count(r, "installRuntime")).toBe(m.installs);
  expect(count(r, "loginRuntime")).toBe(m.logins);
  cov.invariant("one_runtime");
  expect(r.api.submitted.length).toBe(m.submits);
  if (r.nodes.length > 1 && r.api.named.length) {
    expect(new Set(r.api.named)).toEqual(new Set(["mac"]));
    cov.invariant("names_the_node");
  }
  if (m.screen === "chat") {
    const bot = m.name;
    await eventually(() => expect(document.activeElement).toBe(composer()));
    expect(r.api.created).toHaveLength(1);
    const made = r.api.created[0]!;
    expect(made).toMatchObject({ name: bot, identity: "", node: "mac" });
    expect(m.runtimes.find((x) => x.name === made.agent)).toMatchObject({ harness: m.harness, ready: true });
    cov.invariant("name_as_typed");
    expect(screen.getByTestId("chat-title-trigger").textContent).toContain(bot);
    if (m.window) {
      expect(r.api.profiles.profiles[0]!.setup).toBeUndefined();
      expect(screen.getByTestId("first-chat").textContent).toContain(`Give ${bot} something you were going to do today`);
    }
    cov.invariant("lands_in_chat");
    return;
  }
  const text = run().textContent ?? "";
  expect(text).not.toMatch(CLI_TEXT);
  const words = text.replace(/Use Axe Cloud or your own server|Your own server/g, "");
  expect(words).not.toMatch(/\b(server|node|runtime|CLI|daemon|harness)s?\b/i);
  cov.invariant("plain_words");
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = m.screen;
    await this.apply(m, r);
    await settle();
    cov.transition(from, this.name, m.screen);
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class NodeOnline extends Cmd {
  name = "node_online";
  check = (m: Readonly<Model>) => !m.online && m.screen !== "start_failed";
  async apply(m: Model, r: Real) {
    r.api.nodes = r.nodes.map((name) => ({ name, state: "active", connected: true }));
    await announce(r.api);
    m.online = true;
    if (m.screen === "wait") begin(m);
    else if (m.screen === "no_node") m.screen = "connect";
  }
}

class StartFails extends Cmd {
  name = "start_fails";
  constructor(readonly part: "server" | "node") {
    super();
  }
  check = (m: Readonly<Model>) => m.window && !m.online && (m.screen === "connect" || m.screen === "wait");
  async apply(m: Model, r: Real) {
    const a = r.api.profiles.activation;
    const why = "address already in use";
    await act(async () => r.api.setProfiles({ activation: this.part === "server" ? { ...a, phase: "failed", server: "failed", node: "off", error: `Server: ${why}` } : { ...a, node: "failed", nodeError: why, error: `Local node: ${why}` } }));
    m.screen = "start_failed";
    cov.fault("start_failed", true);
  }
  toString = () => `start_fails(${this.part})`;
}

class RetryStart extends Cmd {
  name = "retry_start";
  check = (m: Readonly<Model>) => m.screen === "start_failed";
  async apply(m: Model, r: Real) {
    const before = count(r, "startSetup");
    await press(r, "Try again");
    expect(count(r, "startSetup")).toBe(before + 1);
    // The account picked before it failed goes on.
    if (m.harness) begin(m);
    else m.screen = "connect";
  }
}

class Pick extends Cmd {
  name = "pick";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.screen === "connect";
  async apply(m: Model, r: Real) {
    const a = ACCOUNTS[this.i]!;
    const more = within(run()).queryByRole("button", { name: /^More/ });
    if (this.i > 1 && more) await r.app.user.click(more);
    const row = within(run()).getByRole("button", { name: new RegExp(`^${a.name}`) });
    expect(row.textContent?.includes("Signed in")).toBe(m.online && m.runtimes.some((x) => x.harness === a.harness && x.ready));
    await r.app.user.click(row);
    m.harness = a.harness;
    m.byKey = a.harness === "opencode";
    begin(m);
  }
  toString = () => `pick(${ACCOUNTS[this.i]!.name})`;
}

class Progress extends Cmd {
  name = "progress";
  constructor(readonly percent: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.screen === "install";
  async apply(m: Model, r: Real) {
    r.api.installPercent.set(m.harness!, this.percent);
    await announce(r.api);
    expect(within(run()).getByRole("progressbar").getAttribute("aria-valuenow")).toBe(String(this.percent));
  }
  toString = () => `progress(${this.percent})`;
}

class InstallDone extends Cmd {
  name = "install_done";
  constructor(readonly ok: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => m.screen === "install";
  async apply(m: Model, r: Real) {
    r.api.finishInstall(m.harness!, this.ok ? undefined : "connection timed out");
    await announce(r.api);
    if (this.ok) {
      m.missing = m.missing.filter((h) => h !== m.harness);
      signIn(m);
    } else {
      m.screen = "install_failed";
      cov.fault("install_failed", true);
    }
  }
  toString = () => `install_done(${this.ok})`;
}

class Retry extends Cmd {
  name = "retry";
  check = (m: Readonly<Model>) => ["install_failed", "refused", "bad_form"].includes(m.screen);
  async apply(m: Model, r: Real) {
    const form = m.screen === "bad_form";
    await press(r, "Try again");
    if (form) login(m);
    else begin(m);
  }
}

/** The sign-in page is open: what the app waits for. */
function opened(m: Model) {
  m.screen = m.harness === "codex" ? "device" : "code";
}

class Open extends Cmd {
  name = "open";
  check = (m: Readonly<Model>) => m.screen === "signin";
  async apply(m: Model, r: Real) {
    const before = r.api.calls.length;
    await press(r, "Open sign-in page ↗");
    await settle();
    expect(r.api.calls.slice(before)).toContainEqual({ method: "openExternal", args: [HARNESSES.find((h) => h.harness === m.harness)!.device.url] });
    opened(m);
  }
}

class SwitchWay extends Cmd {
  name = "switch_way";
  check = (m: Readonly<Model>) => (m.screen === "signin" || m.screen === "key") && (m.harness === "claude-code" || m.harness === "codex");
  async apply(m: Model, r: Real) {
    await press(r, m.byKey ? "Sign in with your browser instead" : "Use an API key instead");
    m.byKey = !m.byKey;
    begin(m);
  }
}

class Provider extends Cmd {
  name = "provider";
  constructor(readonly custom: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => m.screen === "provider";
  async apply(m: Model, r: Real) {
    await r.app.user.click(within(run()).getByRole("combobox", { name: "Provider" }));
    await r.app.user.click(screen.getByRole("option", { name: this.custom ? "Other" : "OpenRouter" }));
    login(m);
  }
  toString = () => `provider(${this.custom})`;
}

const SECRET: Record<string, string> = { "claude-code": `sk-ant-${"x".repeat(40)}`, codex: `sk-${"x".repeat(24)}`, opencode: "or-key-1234567890" };

class Type extends Cmd {
  name = "type";
  constructor(readonly valid: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => (m.screen === "code" || m.screen === "key") && !m.typed && (this.valid || (m.screen === "key" && m.harness !== "opencode"));
  async apply(m: Model, r: Real) {
    const inputs = [...run().querySelectorAll<HTMLInputElement>('input[type="text"], input[type="password"]')];
    expect(inputs.length).toBeGreaterThan(0);
    for (const el of inputs) {
      await r.app.user.clear(el);
      await r.app.user.type(el, el.getAttribute("aria-label")?.startsWith("Base URL") ? "https://llm.example.com" : !this.valid ? "nope" : m.screen === "code" ? "browser-code" : SECRET[m.harness!]!);
    }
    const send = within(run()).getByRole("button", { name: m.screen === "code" ? "Finish signing in" : "Connect" }) as HTMLButtonElement;
    expect(send.disabled).toBe(!this.valid);
    cov.guard("submit:valid_value", this.valid);
    m.typed = this.valid;
  }
  toString = () => `type(${this.valid})`;
}

class Submit extends Cmd {
  name = "submit";
  check = (m: Readonly<Model>) => (m.screen === "code" || m.screen === "key") && m.typed;
  async apply(m: Model, r: Real) {
    const typed = m.screen === "code" ? "browser-code" : SECRET[m.harness!]!;
    await press(r, m.screen === "code" ? "Finish signing in" : "Connect");
    await eventually(() => expect(r.api.submitted.length).toBe(m.submits + 1));
    m.submits++;
    const got = r.api.submitted.at(-1)!;
    expect([got.runtime, got.values.secret]).toEqual([m.runtime, typed]);
    expect(r.api.sealedSent.at(-1)).not.toContain(typed);
    cov.invariant("sealed_to_node");
    await announce(r.api);
    settled(m, !m.probeFails);
    m.probeFails = false;
  }
}

class BrowserDone extends Cmd {
  name = "browser_done";
  constructor(readonly ok: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => m.screen === "device";
  async apply(m: Model, r: Real) {
    r.api.settleLogin(m.runtime!, this.ok);
    await announce(r.api);
    settled(m, this.ok);
  }
  toString = () => `browser_done(${this.ok})`;
}

class Back extends Cmd {
  name = "back";
  check = (m: Readonly<Model>) => !["connect", "start_failed", "no_node", "bot", "bot_failed", "name_taken", "chat"].includes(m.screen);
  async apply(m: Model, r: Real) {
    await press(r, "← Back");
    m.harness = null;
    m.screen = "connect";
  }
}

class Elsewhere extends Cmd {
  name = "elsewhere";
  check = (m: Readonly<Model>) => m.window && m.screen === "connect";
  async apply(m: Model, r: Real) {
    await press(r, "Use Axe Cloud or your own server");
    m.screen = "elsewhere";
  }
}

class ArmForm extends Cmd {
  name = "arm_form";
  constructor(readonly kind: "forged" | "expired") {
    super();
  }
  // A device sign-in has no form to forge: only where the next login has one.
  check = (m: Readonly<Model>) => m.armed === "ok" && (m.screen === "provider" || (m.screen === "refused" && m.harness !== "codex") || (m.screen === "install" && m.harness !== "codex"));
  async apply(m: Model, r: Real) {
    r.api.nextForm = this.kind;
    m.armed = this.kind;
  }
  toString = () => `arm_form(${this.kind})`;
}

class ArmProbe extends Cmd {
  name = "arm_probe";
  check = (m: Readonly<Model>) => !m.probeFails && (m.screen === "code" || m.screen === "key");
  async apply(m: Model, r: Real) {
    r.api.probeFails = true;
    m.probeFails = true;
  }
}

/** The next bot is refused once. */
class ArmCreate extends Cmd {
  name = "arm_create";
  check = (m: Readonly<Model>) => !m.createFails && (m.screen === "code" || m.screen === "device" || m.screen === "key" || m.screen === "bot");
  async apply(m: Model, r: Real) {
    const real = r.api.createBot.bind(r.api);
    r.api.createBot = async (b) => {
      r.api.createBot = real;
      return { ok: false, status: 503, error: `bot ${b.name}: try later` };
    };
    m.createFails = true;
  }
}

/** Makes the bot; a taken name is replaced by the next one first. */
class Create extends Cmd {
  name = "create";
  check = (m: Readonly<Model>) => ["bot", "bot_failed", "name_taken"].includes(m.screen);
  async apply(m: Model, r: Real) {
    if (m.screen === "name_taken") {
      m.name = `scout-${Number(/-(\d+)$/.exec(m.name)?.[1] ?? 1) + 1}`;
      const field = within(run()).getByRole("textbox", { name: "Name" });
      await r.app.user.clear(field);
      await r.app.user.type(field, m.name);
      expect(within(run()).queryByText(/is taken/)).toBeNull();
    }
    await press(r, "Create bot");
    if (m.createFails) {
      m.createFails = false;
      m.screen = "bot_failed";
      cov.fault("bot_failed", true);
    } else if (m.taken.includes(m.name)) {
      m.screen = "name_taken";
      cov.fault("name_taken", true);
    } else m.screen = "chat";
  }
}

/** One move: of its generated candidates, the `n`-th that applies in the model's state. */
class Step implements fc.AsyncCommand<Model, Real> {
  private chosen: Cmd | null = null;
  constructor(
    readonly n: number,
    readonly options: Cmd[],
  ) {}
  check = (m: Readonly<Model>) => this.options.some((c) => c.check(m));
  async run(m: Model, r: Real) {
    const valid = this.options.filter((c) => c.check(m));
    this.chosen = valid[this.n % valid.length]!;
    await this.chosen.run(m, r);
  }
  toString = () => this.chosen?.toString() ?? "step";
}

const options = [
  fc.constant(new NodeOnline()),
  fc.constantFrom("server" as const, "node" as const).map((p) => new StartFails(p)),
  fc.constant(new RetryStart()),
  fc.nat(3).map((i) => new Pick(i)),
  fc.nat(3).map((i) => new Pick(i)),
  fc.integer({ min: 0, max: 100 }).map((p) => new Progress(p)),
  fc.boolean().map((ok) => new InstallDone(ok)),
  fc.constant(new InstallDone(true)),
  fc.constant(new Retry()),
  fc.constant(new Open()),
  fc.constant(new Open()),
  fc.constant(new SwitchWay()),
  fc.boolean().map((c) => new Provider(c)),
  fc.boolean().map((v) => new Type(v)),
  fc.constant(new Type(false)),
  fc.constant(new Type(true)),
  fc.constant(new SwitchWay()),
  fc.constant(new Submit()),
  fc.constant(new Submit()),
  fc.boolean().map((ok) => new BrowserDone(ok)),
  fc.constant(new Back()),
  fc.constant(new Elsewhere()),
  fc.constantFrom("forged" as const, "expired" as const).map((k) => new ArmForm(k)),
  fc.constant(new ArmProbe()),
  fc.constant(new ArmCreate()),
  fc.constant(new Create()),
] as fc.Arbitrary<Cmd>[];
const commands = [fc.tuple(fc.nat(10_000), fc.tuple(...options)).map(([n, opts]) => new Step(n, opts))];

const setupArb = fc.record({
  window: fc.boolean(),
  online: fc.boolean(),
  two: fc.boolean(),
  missing: fc.subarray(["claude-code", "codex", "antigravity", "opencode"]),
  earlier: fc.constantFrom("none" as const, "none" as const, "unfinished" as const, "ready" as const),
  taken: fc.constantFrom<string[]>([], [], ["scout"], ["scout", "scout-2"]),
});
type Setup = typeof setupArb extends fc.Arbitrary<infer T> ? T : never;

export const REMOTE: ProfileView = { id: "remote", name: "axe.example.com", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} };

async function arrange(setup: Setup): Promise<{ api: MockApi; model: Model; nodes: string[] }> {
  // Another node, with a key of its own.
  localStorage.clear();
  const api = new MockApi(new Map(), false);
  api.nodes = [];
  if (setup.window) {
    api.noProfiles();
    await act(async () => void (await api.startSetup()));
    api.calls.length = 0;
  } else {
    api.setProfiles({ profiles: [REMOTE], activation: { activeId: "remote", phase: "ready", server: "remote", node: "off" } });
    api.setConn({ host: "axe.example.com" });
  }
  const nodes = setup.two ? ["mac", "spare"] : ["mac"];
  if (setup.online) api.nodes = nodes.map((name) => ({ name, state: "active", connected: true }));
  // A signed-in runtime's program is there.
  const missing = setup.missing.filter((h) => setup.earlier === "none" || h !== "claude-code");
  api.notInstalled = new Set(missing);
  api.runtimes = setup.earlier === "none" ? [] : [runtimeOf("claude-code", "claude-1", setup.earlier === "ready")];
  api.bots = setup.taken.map((n) => botOf(n, { archived: true }));
  return {
    api,
    nodes,
    model: {
      window: setup.window,
      online: setup.online,
      screen: setup.online || setup.window ? "connect" : "no_node",
      missing,
      runtimes: setup.earlier === "none" ? [] : [{ name: "claude-1", harness: "claude-code", ready: setup.earlier === "ready" }],
      harness: null,
      byKey: false,
      runtime: null,
      armed: "ok",
      probeFails: false,
      createFails: false,
      typed: false,
      name: "scout",
      adds: 0,
      installs: 0,
      logins: 0,
      submits: 0,
      taken: setup.taken,
    },
  };
}

describe("The first run (MBT)", () => {
  it(
    "matches the model over generated sequences",
    async () => {
      await runMbt(
        fc.asyncProperty(setupArb, mbtCommands(config, commands, { maxCommands: 24, size: "+2" }), async (setup, cmds) => {
          cov.sequence();
          const { api, model, nodes } = await arrange(setup);
          const real: Real = { api, nodes, app: mountApp(api) };
          await settle();
          cov.transition("start", "mount", model.screen);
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
