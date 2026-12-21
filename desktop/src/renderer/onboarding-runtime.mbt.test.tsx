// @vitest-environment jsdom
/**
 * Model-based test of first-run onboarding before the first bot: the
 * Waiting-for-node gate (States a and b) and Step 1, signing in to a
 * runtime. The real App on a mock server whose node signs sealed forms with
 * a real P-256 key (`MockNode`) and opens the replies Desktop seals. The
 * runs generate the profile (this Mac or a remote server), whether a node
 * is online, which CLIs are missing, an unfinished or ready runtime from an
 * earlier session, and then the user's and the node's moves. A reference
 * model predicts, after every step:
 *
 * - no node online: a calm waiting card (local: starting, or failed with
 *   its reason, Retry and View Logs; remote: waiting), no step strip; it
 *   moves on by itself on the next 3 s poll once a node connects;
 * - Step 1a: the harness picker; a missing CLI installs first (`POST
 *   /api/runtimes/<harness>/install`) with calm progress, then the runtime
 *   is added once (an unfinished one is reused, never duplicated);
 * - Step 1b, by the login's shape: (1) `device.url` + `form` (Claude,
 *   Antigravity): Open Sign-In ↗ and an inline code box; (2) `device.url`
 *   + `device.code`, no form (Codex): the code to copy and Open Sign-In ↗,
 *   continuing when the node finishes; (3) `form` only (API keys, tokens):
 *   masked inputs with live format checks (`formatProblem`);
 * - every form's signature and expiry are checked in the app: a forged or
 *   expired one is refused with "Start sign-in again" and nothing sent;
 * - a sent reply is sealed to the node's key (the node opens exactly the
 *   typed values; no value crosses in clear), shows the node's key
 *   fingerprint first, and never offers an external sealed form;
 * - a login the node rejects shows Try again / Pick another runtime; a
 *   ready runtime moves to Step 2;
 * - no CLI command text shows anywhere.
 */
import { fingerprint } from "@axe/sealed-form";
import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { ONBOARDING_POLL_MS } from "./hub-client";
import { CLI_TEXT } from "../test/cli-text";
import { HARNESSES, MockApi, runtimeOf } from "../test/mock-api";
import { COMMAND, SEED, eventually, mountApp, settle } from "../test/render";

type Shape = "code" | "device" | "key";
type Stage =
  | "wait"
  | "local_failed"
  | "pick"
  | "install"
  | "install_failed"
  | "method"
  | "signin_code"
  | "signin_device"
  | "signin_key"
  | "bad_form"
  | "checking"
  | "failed"
  | "bot";
type Value = "valid" | "spaces" | "prefix" | "short";
type Rt = { name: string; harness: string; ready: boolean };
type How = { method: string; provider?: string; label: string };
type Model = {
  local: boolean;
  online: boolean;
  stage: Stage;
  notInstalled: string[];
  runtimes: Rt[];
  harness: string | null;
  runtime: string | null;
  how: How | null;
  /** The next login's form fault, until a login consumes it. */
  armed: "ok" | "forged" | "expired";
  badReason: "forged" | "expired" | null;
  probeFails: boolean;
  /** The node dropped the unfinished runtime: the next login adds it again. */
  purged: boolean;
  typed: Value | null;
  adds: number;
  installs: number;
  logins: number;
  submits: number;
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp> };

const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("onboarding-runtime", {
  states: ["wait", "local_failed", "pick", "install", "install_failed", "method", "signin_code", "signin_device", "signin_key", "bad_form", "failed", "bot"],
  transitions: ["node_online", "node_fails", "retry_node", "view_logs", "pick", "install_done", "install_retry", "method", "arm_form", "type", "submit", "device_done", "arm_probe", "start_again", "back", "open_sign_in", "toggle_show", "purge"],
  guards: ["submit:valid_value"],
  invariants: ["stage", "strip", "no_duplicate_add", "sealed_to_node", "fingerprint_shown", "no_cli_text", "no_external_form", "polls_3s"],
  faults: ["form_forged", "form_expired", "probe_failed", "install_failed", "local_node_failed", "runtime_purged"],
});

const DISPLAY = Object.fromEntries(HARNESSES.map((h) => [h.harness, h.display]));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const howsOf = (harness: string): How[] => {
  const h = HARNESSES.find((x) => x.harness === harness)!;
  return [
    ...h.methods.map((m) => ({ method: m.method, label: cap(m.label) })),
    ...h.providers.map((p) => ({ method: "api_key", provider: p.id, label: p.custom ? `${p.label}…` : `${p.label} API key` })),
  ];
};
const checkOf = (harness: string, how: How) => HARNESSES.find((x) => x.harness === harness)!.methods.find((m) => m.method === how.method)?.check;
const shapeOf = (harness: string, how: How): Shape => {
  if (how.method !== "device") return "key";
  return HARNESSES.find((x) => x.harness === harness)!.device.code ? "device" : "code";
};
const SIGNIN: Record<Shape, Stage> = { code: "signin_code", device: "signin_device", key: "signin_key" };
const signin = (m: Model) => m.stage === "signin_code" || m.stage === "signin_key";

/** The value a field gets for `kind` under `check` (none: any one line). */
function valueOf(kind: Value, check?: { prefix: string; min: number; max: number }) {
  const prefix = check?.prefix ?? "or-";
  const min = check?.min ?? 12;
  if (kind === "valid") return prefix + "x".repeat(min);
  if (kind === "spaces") return prefix + "x".repeat(min / 2) + " " + "x".repeat(min / 2);
  if (kind === "prefix") return "zz-" + "x".repeat(min);
  return prefix + "x";
}
/** Whether the typed value has a format problem the UI must show. */
const problem = (m: Model) => !!m.typed && m.typed !== "valid" && m.stage === "signin_key" && !!checkOf(m.harness!, m.how!);

/** A login of `how` on the model's runtime: its shape, or a refused form. */
function login(m: Model, how: How) {
  m.how = how;
  m.logins++;
  if (m.purged) {
    // Refused for the missing runtime, added again, logged in again.
    m.purged = false;
    m.runtime = fresh(m, m.harness!).name;
    m.logins++;
    cov.fault("runtime_purged", true);
  }
  m.typed = null;
  const shape = shapeOf(m.harness!, how);
  const armed = m.armed;
  m.armed = "ok";
  if (shape !== "device" && armed !== "ok") {
    m.stage = "bad_form";
    m.badReason = armed;
    cov.fault(armed === "forged" ? "form_forged" : "form_expired", true);
    return;
  }
  m.badReason = null;
  m.stage = SIGNIN[shape];
}

/** The runtime of `harness` is added (or an unfinished one reused); then its sign-in. */
/** A new runtime of `harness`, named as the node names it. */
function fresh(m: Model, harness: string): Rt {
  let n = 1;
  while (m.runtimes.some((x) => x.name === `${harness}-${n}`)) n++;
  const r = { name: `${harness}-${n}`, harness, ready: false };
  m.runtimes.push(r);
  m.adds++;
  return r;
}

function added(m: Model, harness: string) {
  m.harness = harness;
  const r = m.runtimes.find((x) => x.harness === harness && !x.ready) ?? fresh(m, harness);
  m.runtime = r.name;
  const hows = howsOf(harness);
  if (hows.length === 1) login(m, hows[0]);
  else m.stage = "method";
}

const readyRuntime = (m: Model) => m.runtimes.some((r) => r.ready);
const card = () => screen.getByTestId("onboarding");
const title = () => card().querySelector("h2")?.textContent ?? "";

/** The poll timers, advanced by one 3 s period. */
async function poll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ONBOARDING_POLL_MS);
  });
  await settle();
}

async function check(m: Model, r: Real) {
  const api = r.api;
  await eventually(() => expect(screen.getByTestId("onboarding")).toBeTruthy());
  const d = DISPLAY[m.harness ?? ""] ?? "";
  await eventually(() => {
    switch (m.stage) {
      case "wait":
        expect(screen.getByTestId("waiting-for-node").dataset.where).toBe(m.local ? "local" : "remote");
        expect(title()).toBe(m.local ? "Starting the local node on this Mac…" : "No node is online on this server yet");
        break;
      case "local_failed":
        expect(title()).toBe("The local node did not start");
        expect(within(card()).getByRole("alert").textContent).toContain("address already in use");
        expect(within(card()).getByRole("button", { name: "View Logs" })).toBeTruthy();
        break;
      case "pick":
        expect(within(card()).getByRole("radiogroup", { name: "Runtime" })).toBeTruthy();
        for (const h of HARNESSES)
          expect(within(card()).getByRole("radio", { name: new RegExp(`^${h.display}`) }).closest("label")!.textContent).toContain(
            m.notInstalled.includes(h.harness) ? "Installs its CLI first" : "Ready to sign in",
          );
        break;
      case "install":
        expect(title()).toBe(`Installing the ${d} CLI…`);
        expect(screen.getByTestId("installing")).toBeTruthy();
        break;
      case "install_failed":
        expect(within(card()).getByRole("alert").textContent).toContain(`The ${d} CLI did not install`);
        break;
      case "method":
        expect(title()).toBe(`Sign in to ${d}`);
        expect(
          within(within(card()).getByRole("group", { name: "Sign-in method" }))
            .getAllByRole("button")
            .map((b) => b.textContent),
        ).toEqual(howsOf(m.harness!).map((h) => h.label));
        break;
      case "signin_code":
        expect(title()).toBe(`Sign in to ${d}`);
        expect(within(card()).getByRole("button", { name: "Open Sign-In ↗" })).toBeTruthy();
        expect(within(card()).getByText("2. Paste the code here")).toBeTruthy();
        expect((within(card()).getByPlaceholderText("Paste the code from your browser…") as HTMLInputElement).type).toBe("text");
        expect(within(card()).getByRole("button", { name: "Finish sign-in" })).toBeTruthy();
        break;
      case "signin_device":
        expect(title()).toBe(`Sign in to ${d}`);
        expect(screen.getByTestId("device-code").textContent).toBe("WDXJ-9K4P");
        expect(within(card()).getByRole("button", { name: /^(Copy code|Copied)$/ })).toBeTruthy();
        expect(within(card()).getByRole("button", { name: "Open Sign-In ↗" })).toBeTruthy();
        expect(within(card()).queryByRole("textbox")).toBeNull();
        expect(screen.getByTestId("onboarding-status").textContent).toBe("Waiting for browser confirmation…");
        break;
      case "signin_key":
        expect(title()).toBe(`Sign in to ${d}`);
        expect(within(card()).getByRole("button", { name: "Seal and send" })).toBeTruthy();
        expect(within(card()).queryByRole("button", { name: "Open Sign-In ↗" })).toBeNull();
        break;
      case "bad_form":
        expect(within(card()).getByRole("alert").textContent).toMatch(m.badReason === "expired" ? /could not be verified: this form expired/ : /could not be verified: the form's signature does not match/);
        expect(within(card()).getByRole("button", { name: "Start sign-in again" })).toBeTruthy();
        expect(within(card()).queryByRole("textbox")).toBeNull();
        break;
      case "checking":
        expect(screen.getByTestId("checking")).toBeTruthy();
        break;
      case "failed":
        expect(within(card()).getByRole("alert").textContent).toContain(`${d} did not accept the sign-in: invalid credentials`);
        expect(within(card()).getByRole("button", { name: "Try again" })).toBeTruthy();
        expect(within(card()).getByRole("button", { name: "Pick another runtime" })).toBeTruthy();
        break;
      case "bot":
        expect(title()).toBe("Create your first bot");
        break;
    }
  });
  cov.invariant("stage");
  // The strip: none while waiting for a node, then Runtime → First bot.
  const step = m.stage === "wait" || m.stage === "local_failed" ? "0" : m.stage === "bot" ? "2" : "1";
  expect(card().dataset.step).toBe(step);
  if (step !== "0") expect(within(card()).getByRole("list", { name: "Setup steps" }).textContent).toBe("1Runtime2First bot");
  cov.invariant("strip");
  if (signin(m)) {
    // The node's key fingerprint, from the verified spec, before anything is sent.
    const fp = await fingerprint((await api.mockNode()).rawKey);
    expect(screen.getByTestId("sealed-note").textContent).toContain(fp);
    cov.invariant("fingerprint_shown");
    const p = screen.queryByTestId("format-problem");
    expect(!!p).toBe(problem(m));
    const submit = within(card()).getByRole("button", { name: m.stage === "signin_code" ? "Finish sign-in" : "Seal and send" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(!m.typed || problem(m));
  }
  expect(api.calls.filter((c) => c.method === "addRuntime").length).toBe(m.adds);
  expect(api.calls.filter((c) => c.method === "installRuntime").length).toBe(m.installs);
  expect(api.calls.filter((c) => c.method === "loginRuntime").length).toBe(m.logins);
  cov.invariant("no_duplicate_add");
  expect(api.submitted.length).toBe(m.submits);
  const text = document.body.textContent ?? "";
  expect(text).not.toMatch(CLI_TEXT);
  cov.invariant("no_cli_text");
  expect(text).not.toMatch(/open sealed form|sealed\.v1\./i);
  cov.invariant("no_external_form");
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = m.stage;
    await this.apply(m, r);
    await settle();
    cov.transition(from, this.name, m.stage);
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class NodeOnline extends Cmd {
  name = "node_online";
  check = (m: Readonly<Model>) => !m.online;
  async apply(m: Model, r: Real) {
    r.api.nodes = [{ name: "mac", state: "active", connected: true }];
    if (m.stage === "local_failed") r.api.setProfiles({ activation: { ...r.api.profiles.activation, node: "unmanaged", error: undefined } });
    const before = r.api.calls.filter((c) => c.method === "listNodes").length;
    await poll();
    // The gate rereads the nodes on its 3 s poll and moves on by itself.
    expect(r.api.calls.filter((c) => c.method === "listNodes").length).toBeGreaterThan(before);
    cov.invariant("polls_3s");
    m.online = true;
    m.stage = readyRuntime(m) ? "bot" : "pick";
  }
}

class NodeFails extends Cmd {
  name = "node_fails";
  check = (m: Readonly<Model>) => m.stage === "wait" && m.local;
  async apply(m: Model, r: Real) {
    await act(async () => r.api.setProfiles({ activation: { ...r.api.profiles.activation, node: "failed", error: "The node exited: address already in use" } }));
    m.stage = "local_failed";
    cov.fault("local_node_failed", true);
  }
}

class RetryNode extends Cmd {
  name = "retry_node";
  check = (m: Readonly<Model>) => m.stage === "local_failed";
  async apply(m: Model, r: Real) {
    await r.app.user.click(within(card()).getByRole("button", { name: "Retry" }));
    expect(r.api.calls.some((c) => c.method === "restartDaemons")).toBe(true);
    m.stage = "wait";
  }
}

class ViewLogs extends Cmd {
  name = "view_logs";
  check = (m: Readonly<Model>) => m.stage === "local_failed";
  async apply(_m: Model, r: Real) {
    const before = r.api.calls.length;
    await r.app.user.click(within(card()).getByRole("button", { name: "View Logs" }));
    // Not calls.at(-1): a background poll (bots, nodes) may land after the click's call.
    expect(r.api.calls.slice(before)).toContainEqual({ method: "revealDir", args: ["this-mac", "node"] });
  }
}

class Pick extends Cmd {
  name = "pick";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.stage === "pick";
  async apply(m: Model, r: Real) {
    const h = HARNESSES[this.i % HARNESSES.length].harness;
    await r.app.user.click(within(card()).getByRole("radio", { name: new RegExp(`^${DISPLAY[h]}`) }));
    await r.app.user.click(within(card()).getByRole("button", { name: "Continue" }));
    if (m.notInstalled.includes(h)) {
      m.harness = h;
      m.installs++;
      m.stage = "install";
      return;
    }
    added(m, h);
  }
  toString = () => `pick(${HARNESSES[this.i % HARNESSES.length].harness})`;
}

class InstallDone extends Cmd {
  name = "install_done";
  constructor(readonly ok: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => m.stage === "install";
  async apply(m: Model, r: Real) {
    r.api.finishInstall(m.harness!, this.ok ? undefined : "network unreachable");
    await poll();
    if (!this.ok) {
      m.stage = "install_failed";
      cov.fault("install_failed", true);
      return;
    }
    m.notInstalled = m.notInstalled.filter((h) => h !== m.harness);
    added(m, m.harness!);
  }
  toString = () => `install_done(${this.ok})`;
}

class InstallRetry extends Cmd {
  name = "install_retry";
  check = (m: Readonly<Model>) => m.stage === "install_failed";
  async apply(m: Model, r: Real) {
    await r.app.user.click(within(card()).getByRole("button", { name: "Try again" }));
    m.installs++;
    m.stage = "install";
  }
}

class Method extends Cmd {
  name = "method";
  constructor(readonly i: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.stage === "method";
  async apply(m: Model, r: Real) {
    const hows = howsOf(m.harness!);
    const how = hows[this.i % hows.length];
    await r.app.user.click(within(card()).getByRole("button", { name: how.label }));
    login(m, how);
  }
  toString = () => `method(${this.i})`;
}

class ArmForm extends Cmd {
  name = "arm_form";
  constructor(readonly kind: "forged" | "expired") {
    super();
  }
  check = (m: Readonly<Model>) => m.armed === "ok" && ["pick", "method", "bad_form", "failed", "install"].includes(m.stage);
  async apply(m: Model, r: Real) {
    r.api.nextForm = this.kind;
    m.armed = this.kind;
  }
  toString = () => `arm_form(${this.kind})`;
}

class Type extends Cmd {
  name = "type";
  constructor(readonly kind: Value) {
    super();
  }
  check = (m: Readonly<Model>) => signin(m);
  async apply(m: Model, r: Real) {
    const inputs = [...card().querySelectorAll<HTMLInputElement>('input[type="text"], input[type="password"]')];
    expect(inputs.length).toBeGreaterThan(0);
    const check = m.stage === "signin_key" ? checkOf(m.harness!, m.how!) : undefined;
    for (const el of inputs) {
      const base = el.getAttribute("aria-label")?.startsWith("Base URL");
      await r.app.user.clear(el);
      await r.app.user.type(el, base ? "https://llm.example.com" : valueOf(this.kind, check));
    }
    m.typed = this.kind;
    // Seal and send / Finish sign-in is enabled exactly for a valid value (check()).
    cov.guard("submit:valid_value", !problem(m));
  }
  toString = () => `type(${this.kind})`;
}

class ToggleShow extends Cmd {
  name = "toggle_show";
  check = (m: Readonly<Model>) => m.stage === "signin_key";
  async apply(_m: Model, r: Real) {
    const field = card().querySelector<HTMLInputElement>('input[aria-label]:not([aria-label^="Base URL"])')!;
    expect(field.type).toBe("password");
    const show = within(card()).getAllByRole("button", { name: "Show" })[0];
    await r.app.user.click(show);
    expect(card().querySelector<HTMLInputElement>('input[aria-label]:not([aria-label^="Base URL"])')!.type).toBe("text");
    await r.app.user.click(within(card()).getAllByRole("button", { name: "Hide" })[0]);
  }
}

class Submit extends Cmd {
  name = "submit";
  check = (m: Readonly<Model>) => signin(m) && !!m.typed;
  async apply(m: Model, r: Real) {
    const valid = !problem(m);
    cov.guard("submit:valid_value", valid);
    if (!valid) return;
    const before = r.api.sealedSent.length;
    await r.app.user.click(within(card()).getByRole("button", { name: m.stage === "signin_code" ? "Finish sign-in" : "Seal and send" }));
    await eventually(() => expect(r.api.submitted.length).toBe(m.submits + 1));
    // The node opened exactly what was typed; only ciphertext crossed.
    const got = r.api.submitted.at(-1)!;
    const check = m.stage === "signin_key" ? checkOf(m.harness!, m.how!) : undefined;
    const typed = valueOf(m.typed!, check);
    expect(got.runtime).toBe(m.runtime);
    expect(got.values.secret).toBe(typed);
    for (const s of r.api.sealedSent.slice(before)) expect(s).not.toContain(typed);
    cov.invariant("sealed_to_node");
    m.submits++;
    await poll();
    settled(m, !m.probeFails);
    m.probeFails = false;
  }
}

/** The node's login check of the model's runtime passed or failed. */
function settled(m: Model, ok: boolean) {
  if (ok) {
    m.runtimes.find((x) => x.name === m.runtime)!.ready = true;
    m.stage = "bot";
  } else {
    m.stage = "failed";
    cov.fault("probe_failed", true);
  }
}

class DeviceDone extends Cmd {
  name = "device_done";
  constructor(readonly ok: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => m.stage === "signin_device";
  async apply(m: Model, r: Real) {
    r.api.settleLogin(m.runtime!, this.ok);
    await poll();
    settled(m, this.ok);
  }
  toString = () => `device_done(${this.ok})`;
}

class ArmProbe extends Cmd {
  name = "arm_probe";
  check = (m: Readonly<Model>) => signin(m) && !m.probeFails;
  async apply(m: Model, r: Real) {
    r.api.probeFails = true;
    m.probeFails = true;
  }
}

class StartAgain extends Cmd {
  name = "start_again";
  check = (m: Readonly<Model>) => m.stage === "bad_form" || m.stage === "failed";
  async apply(m: Model, r: Real) {
    await r.app.user.click(within(card()).getByRole("button", { name: m.stage === "failed" ? "Try again" : "Start sign-in again" }));
    login(m, m.how!);
  }
}

class Purge extends Cmd {
  name = "purge";
  check = (m: Readonly<Model>) => m.stage === "bad_form" && !m.purged;
  async apply(m: Model, r: Real) {
    r.api.runtimes = r.api.runtimes.filter((x) => x.name !== m.runtime);
    m.runtimes = m.runtimes.filter((x) => x.name !== m.runtime);
    m.purged = true;
  }
}

class OpenSignIn extends Cmd {
  name = "open_sign_in";
  check = (m: Readonly<Model>) => m.stage === "signin_code" || m.stage === "signin_device";
  async apply(m: Model, r: Real) {
    const before = r.api.calls.length;
    await r.app.user.click(within(card()).getByRole("button", { name: "Open Sign-In ↗" }));
    expect(r.api.calls.slice(before)).toContainEqual({ method: "openExternal", args: [HARNESSES.find((h) => h.harness === m.harness)!.device.url] });
  }
}

class Back extends Cmd {
  name = "back";
  check = (m: Readonly<Model>) => ["install", "install_failed", "method", "signin_code", "signin_device", "signin_key", "bad_form", "failed"].includes(m.stage);
  async apply(m: Model, r: Real) {
    await r.app.user.click(within(card()).getByRole("button", { name: m.stage === "failed" ? "Pick another runtime" : "Back to runtimes" }));
    m.stage = "pick";
    m.purged = false;
  }
}

/**
 * One user or node move: of its generated candidates, the `n`-th that
 * applies in the model's state, so every step of a sequence does something.
 */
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
  }
  toString = () => this.chosen?.toString() ?? "step";
}

const options = [
  fc.constant(new NodeOnline()),
  fc.constant(new NodeFails()),
  fc.constant(new RetryNode()),
  fc.constant(new ViewLogs()),
  fc.nat(7).map((i) => new Pick(i)),
  fc.boolean().map((ok) => new InstallDone(ok)),
  fc.constant(new InstallRetry()),
  fc.nat(3).map((i) => new Method(i)),
  fc.constantFrom("forged" as const, "expired" as const).map((k) => new ArmForm(k)),
  fc.constantFrom<Value>("valid", "valid", "spaces", "prefix", "short").map((k) => new Type(k)),
  fc.constant(new ToggleShow()),
  fc.constant(new Submit()),
  fc.boolean().map((ok) => new DeviceDone(ok)),
  fc.constant(new ArmProbe()),
  fc.constant(new StartAgain()),
  fc.constant(new OpenSignIn()),
  fc.constant(new Purge()),
  fc.constant(new Back()),
  // Progress moves twice over: sequences reach a signed-in runtime often,
  // and local-node failure + probe failure stay reachable on fresh seeds.
  fc.constant(new NodeFails()),
  fc.constant(new NodeFails()),
  fc.constant(new ViewLogs()),
  fc.constant(new ViewLogs()),
  fc.constant(new ArmProbe()),
  fc.constant(new Type("valid")),
  fc.constantFrom<Value>("spaces", "prefix", "short").map((k) => new Type(k)),
  fc.constant(new Submit()),
  fc.constant(new Submit()),
  fc.constant(new DeviceDone(true)),
  fc.nat(3).map((i) => new Method(i)),
  fc.constant(new NodeOnline()),
] as fc.Arbitrary<Cmd>[];
const commands = [fc.tuple(fc.nat(10_000), fc.tuple(...options)).map(([n, opts]) => new Step(n, opts))];

const setupArb = fc.record({
  local: fc.boolean(),
  online: fc.boolean(),
  missing: fc.subarray(["codex", "antigravity", "opencode"]),
  earlier: fc.constantFrom("none", "none", "unfinished", "ready"),
});
type Setup = { local: boolean; online: boolean; missing: string[]; earlier: "none" | "unfinished" | "ready" };

/** The mock server and the model for a generated setup, before the app mounts. */
function arrange(setup: Setup): { api: MockApi; model: Model } {
  const api = new MockApi(new Map(), false);
  if (!setup.local)
    api.setProfiles({
      profiles: [{ id: "remote", name: "axe.example.com", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} }],
      activation: { activeId: "remote", phase: "ready", server: "remote", node: "off" },
    });
  api.nodes = setup.online ? [{ name: "mac", state: "active", connected: true }] : [];
  api.notInstalled = new Set(setup.missing);
  const runtimes: Rt[] = setup.earlier === "none" ? [] : [{ name: "claude-1", harness: "claude", ready: setup.earlier === "ready" }];
  api.runtimes = runtimes.map((r) => runtimeOf(r.harness, r.name, r.ready));
  const model: Model = {
    local: setup.local,
    online: setup.online,
    stage: !setup.online ? "wait" : runtimes.some((r) => r.ready) ? "bot" : "pick",
    notInstalled: [...setup.missing],
    runtimes,
    harness: null,
    runtime: null,
    how: null,
    armed: "ok",
    badReason: null,
    probeFails: false,
    purged: false,
    typed: null,
    adds: 0,
    installs: 0,
    logins: 0,
    submits: 0,
  };
  return { api, model };
}

describe("Onboarding: waiting for a node and Step 1, runtime sign-in (MBT)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("polls every 3 s", () => expect(ONBOARDING_POLL_MS).toBe(3000));

  it(
    "matches the model over generated sequences",
    async () => {
      await runMbt(
        fc.asyncProperty(setupArb, mbtCommands(config, commands, { maxCommands: 24, size: "+2" }), async (setup, cmds) => {
          cov.sequence();
          const { api, model } = arrange(setup);
          const real: Real = { api, app: mountApp(api) };
          await settle();
          cov.transition("start", "mount", model.stage);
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

  // After the MBT: its coverage is the generated runs' alone.
  it("shows a re-added runtime's failure even in the same node second as the dropped one's", async () => {
    // Node failure timestamps are whole seconds. The view can still show the
    // dropped runtime under the same name; its failure must not hide the new one.
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 20, 12, 0, 0, 300));
    const { api, model } = arrange({ local: true, online: true, missing: [], earlier: "none" });
    const real: Real = { api, app: mountApp(api) };
    await settle();
    await check(model, real);
    const claude = HARNESSES.findIndex((h) => h.harness === "claude");
    const apiKey = howsOf("claude").findIndex((h) => h.method === "api_key");
    for (const cmd of [
      new Pick(claude),
      new Method(apiKey),
      new ArmProbe(),
      new Type("valid"),
      new Submit(),
      new ArmForm("forged"),
      new StartAgain(),
      new Purge(),
      new StartAgain(),
      new ArmProbe(),
      new Type("valid"),
      new Submit(),
    ]) {
      expect(cmd.check(model)).toBe(true);
      await cmd.run(model, real);
    }
    expect(model.stage).toBe("failed");
    expect(model.adds).toBe(2);
  });
});
