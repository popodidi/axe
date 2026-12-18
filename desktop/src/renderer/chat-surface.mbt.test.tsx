// @vitest-environment jsdom
/**
 * Model-based test of the renderer: the real App (canvas, HUD,
 * `<ChatSurface />`, composer, ⌘K, lightbox) on a mock server API
 * (src/test/mock-api.ts), the boundary whose answers and connection state
 * the sequences generate. A reference model predicts, after every step:
 * the companion's form (pill, card, focus, side; ⌘B docks and floats back
 * to the last floating form) and which layers are open (Esc closes only
 * the topmost: lightbox > ⌘K > recording > thread > focus > card; docked,
 * only the thread), the chat shown,
 * the drafts on "disk" (they survive a full restart and are cleared only by
 * a send), that a bot-to-bot chat never has a composer, that a thread never
 * offers Reply in thread, that a bot button sends one press however often
 * it is clicked, and that message text never becomes HTML.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { ConnStatus } from "../shared/ipc";
import { MockApi } from "../test/mock-api";
import { COMMAND, SEED, composerValue, eventually, mountApp, setComposerValue, settle } from "../test/render";

type Form = "pill" | "focus" | "full" | "side";
type Model = {
  form: Form;
  lastFloat: "focus" | "full";
  chat: 1 | 2 | 3;
  thread: boolean;
  cmdk: boolean;
  lightbox: boolean;
  recording: boolean;
  conn: ConnStatus;
  drafts: Map<number, string>;
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp> };

const config = mbtConfig({ cases: 100, seed: SEED });
const cov = new Coverage("chat-surface", {
  states: ["pill", "focus", "full", "side", "thread", "cmdk", "recording", "blocked"],
  transitions: ["esc", "pill", "expand", "dock", "thread", "cmdk", "pick", "type", "send", "restart", "press", "lightbox", "record", "stop_voice", "conn", "html"],
  guards: ["press:single_submit"],
  invariants: ["form", "layers", "drafts_on_disk", "readonly_no_composer", "thread_no_reply_action", "no_raw_html", "composer_shows_draft"],
  faults: ["offline", "unauthorized", "client_too_old", "server_too_old", "reconnecting"],
});

const blocked = (m: Model) => ["offline", "unauthorized", "client_too_old", "server_too_old"].includes(m.conn);
const open = (m: Model) => m.form !== "pill";
const surface = (m: Model) => open(m) && !blocked(m);
const stateOf = (m: Model) =>
  blocked(m) ? "blocked" : m.lightbox ? "lightbox" : m.cmdk ? "cmdk" : m.recording ? "recording" : m.thread ? "thread" : m.form;
const key = (chat: number) => `this-mac\u0000owner\u0000${chat}`;
const HTML = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script> **bold**';

function seed(api: MockApi) {
  api.say(1, "bot:cos", "a picture", { attachments: [{ sha256: "b".repeat(64), name: "shot.png", mime: "image/png" }] });
}

const hud = () => screen.getByTestId("hud");
const primaryComposer = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
const rootMessage = () => [...hud().querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"));

async function check(m: Model, r: Real) {
  await eventually(() => expect(hud().dataset.form).toBe(m.form));
  cov.invariant("form");
  await eventually(() => {
    expect(!!screen.queryByTestId("cmdk")).toBe(m.cmdk);
    expect(!!document.querySelector('[role="dialog"][aria-label="shot.png"]')).toBe(m.lightbox);
    expect(!!screen.queryByTestId("voice-strip")).toBe(m.recording);
    if (!blocked(m)) expect(!!hud().querySelector('[data-pane="thread"]')).toBe(m.thread);
    expect(document.querySelectorAll("[data-axe-layer]").length).toBe(+m.cmdk + +m.lightbox + +m.recording);
  });
  cov.invariant("layers");
  for (const c of [1, 2, 3]) expect(r.api.disk.get(key(c)) ?? "").toBe(m.drafts.get(c) ?? "");
  cov.invariant("drafts_on_disk");
  if (blocked(m)) {
    expect(within(hud()).queryByTestId("chat-surface")).toBeNull();
    return;
  }
  await eventually(() => expect(within(hud()).getByRole("button", { name: /^Switch chat/, hidden: true }).textContent).toContain(m.chat === 3 ? "cos ↔ ops" : m.chat === 1 ? "cos" : "ops"));
  if (m.chat === 3) {
    expect(primaryComposer()).toBeNull();
    expect(screen.getByText(/Read-only view of bot-to-bot conversation/)).toBeTruthy();
  } else {
    await eventually(() => expect(composerValue(primaryComposer())).toBe(m.drafts.get(m.chat) ?? ""));
    cov.invariant("composer_shows_draft");
  }
  cov.invariant("readonly_no_composer");
  const thread = document.querySelector('[data-pane="thread"]');
  if (thread) expect([...thread.querySelectorAll("button")].some((b) => b.getAttribute("aria-label") === "Reply in thread")).toBe(false);
  cov.invariant("thread_no_reply_action");
  const surf = within(hud()).getByTestId("chat-surface");
  expect(surf.querySelector("script,[onerror]")).toBeNull();
  expect(surf.querySelector('img[src="x"]')).toBeNull();
  cov.invariant("no_raw_html");
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = stateOf(m);
    await this.apply(m, r);
    await settle();
    cov.transition(from, this.name, stateOf(m));
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class Esc extends Cmd {
  name = "esc";
  check = () => true;
  async apply(m: Model) {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    if (m.lightbox) m.lightbox = false;
    else if (m.cmdk) m.cmdk = false;
    else if (m.recording) m.recording = false;
    else if (m.form === "pill") return;
    else if (m.thread) m.thread = false;
    else if (m.form === "side") return;
    else if (m.form === "full") Object.assign(m, { form: "focus", lastFloat: "focus" });
    else m.form = "pill";
  }
}

class Pill extends Cmd {
  name = "pill";
  check = (m: Readonly<Model>) => m.form === "pill" && !m.cmdk;
  async apply(m: Model, r: Real) {
    await r.app.user.click(screen.getByTestId("hud-pill"));
    Object.assign(m, { form: "focus", lastFloat: "focus" });
  }
}

class Expand extends Cmd {
  name = "expand";
  check = (m: Readonly<Model>) => !m.cmdk && !m.lightbox;
  async apply(m: Model) {
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true, shiftKey: true });
    if (m.form === "side") return;
    m.form = m.lastFloat = m.form === "full" ? "focus" : "full";
  }
}

class Dock extends Cmd {
  name = "dock";
  check = (m: Readonly<Model>) => !m.cmdk && !m.lightbox;
  async apply(m: Model) {
    fireEvent.keyDown(document.body, { key: "b", ctrlKey: true });
    if (m.form === "side") m.form = m.lastFloat;
    else Object.assign(m, { form: "side", lastFloat: m.form === "full" ? "full" : "focus" });
  }
}

class OpenThread extends Cmd {
  name = "thread";
  check = (m: Readonly<Model>) => surface(m) && m.chat === 1 && !m.thread && !m.cmdk && !m.lightbox && !m.recording;
  async apply(m: Model, r: Real) {
    const msg = rootMessage()!;
    const pill = [...msg.querySelectorAll("button")].find((b) => /replies|reply$/.test(b.textContent ?? "") && b.textContent?.startsWith("↳"));
    const action = [...msg.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Reply in thread");
    await r.app.user.click(pill ?? action!);
    m.thread = true;
  }
}

class Cmdk extends Cmd {
  name = "cmdk";
  check = (m: Readonly<Model>) => !m.lightbox;
  async apply(m: Model) {
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    m.cmdk = !m.cmdk;
  }
}

class Pick extends Cmd {
  name = "pick";
  constructor(readonly chat: 1 | 2 | 3) {
    super();
  }
  check = (m: Readonly<Model>) => m.cmdk && !blocked(m);
  async apply(m: Model, r: Real) {
    const label = this.chat === 3 ? "cos ↔ ops" : this.chat === 1 ? "cos" : "ops";
    const opt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === label)!;
    await r.app.user.click(opt);
    m.cmdk = false;
    // Unified canvas routing: ⌘K resource pick opens an axe.chat canvas pane
    // and transitions full -> side without changing the companion's active chat.
    if (m.form === "full") m.form = "side";
  }
  toString = () => `pick(${this.chat})`;
}

class Type extends Cmd {
  name = "type";
  constructor(readonly text: string) {
    super();
  }
  check = (m: Readonly<Model>) => surface(m) && !m.cmdk && !m.lightbox && !m.recording;
  async apply(m: Model, r: Real) {
    const writable = m.chat !== 3;
    if (!writable) return;
    const el = primaryComposer()!;
    const next = (m.drafts.get(m.chat) ?? "") + this.text;
    await setComposerValue(r.app.user, el, next);
    m.drafts.set(m.chat, next);
  }
  toString = () => `type(${JSON.stringify(this.text)})`;
}

class Send extends Cmd {
  name = "send";
  check = (m: Readonly<Model>) => surface(m) && m.chat !== 3 && !m.cmdk && !m.lightbox && !m.recording && !!m.drafts.get(m.chat)?.trim();
  async apply(m: Model, r: Real) {
    const el = primaryComposer()!;
    const before = r.api.calls.filter((c) => c.method === "sendMessage").length;
    fireEvent.keyDown(el, { key: "Enter" });
    await eventually(() => expect(r.api.calls.filter((c) => c.method === "sendMessage").length).toBe(before + 1));
    m.drafts.delete(m.chat);
  }
}

class Restart extends Cmd {
  name = "restart";
  check = (m: Readonly<Model>) => !blocked(m);
  async apply(m: Model, r: Real) {
    r.app.unmount();
    r.app = mountApp(r.api);
    Object.assign(m, { form: "focus", lastFloat: "focus", chat: 1, thread: false, cmdk: false, lightbox: false, recording: false });
  }
}

class Press extends Cmd {
  name = "press";
  constructor(readonly clicks: number) {
    super();
  }
  check = (m: Readonly<Model>) => surface(m) && m.chat === 1 && !m.cmdk && !m.lightbox && !m.recording;
  async apply(_m: Model, r: Real) {
    const msg = rootMessage()!;
    const btn = [...msg.querySelectorAll<HTMLButtonElement>('[aria-label="Bot actions"] button')].find((b) => b.textContent?.startsWith("Approve"))!;
    const enabled = !btn.disabled;
    cov.guard("press:single_submit", enabled);
    const before = r.api.calls.filter((c) => c.method === "pressButton").length;
    r.api.holding.add("pressButton");
    for (let i = 0; i < this.clicks; i++) fireEvent.click(btn);
    await settle();
    expect(r.api.calls.filter((c) => c.method === "pressButton").length).toBe(before + (enabled ? 1 : 0));
    r.api.holding.delete("pressButton");
    await act(async () => r.api.release());
    await settle();
    expect(btn.disabled).toBe(true);
  }
  toString = () => `press(x${this.clicks})`;
}

class OpenLightbox extends Cmd {
  name = "lightbox";
  check = (m: Readonly<Model>) => surface(m) && m.chat === 1 && !m.cmdk && !m.lightbox && !m.recording;
  async apply(m: Model, r: Real) {
    await r.app.user.click(screen.getAllByRole("button", { name: "Open image shot.png" })[0]);
    // Unified canvas routing: message image attachment opens axe.blob in canvas
    // (transitioning full -> side) instead of a separate lightbox modal.
    if (m.form === "full") m.form = "side";
  }
}

class Record extends Cmd {
  name = "record";
  check = (m: Readonly<Model>) => surface(m) && m.chat !== 3 && !m.cmdk && !m.lightbox && !m.recording;
  async apply(m: Model) {
    fireEvent.keyDown(primaryComposer()!, { code: "Space", key: " ", altKey: true });
    m.recording = true;
  }
}

/** Done right away: under a second, so nothing is transcribed or sent and
 * the draft stays as it was. */
class StopVoice extends Cmd {
  name = "stop_voice";
  check = (m: Readonly<Model>) => surface(m) && m.recording && !m.cmdk && !m.lightbox;
  async apply(m: Model, r: Real) {
    const before = r.api.calls.filter((c) => c.method === "sendMessage" || c.method === "transcribe").length;
    await eventually(() => expect(screen.getByRole("button", { name: "Stop and transcribe" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    m.recording = false;
    await settle();
    expect(r.api.calls.filter((c) => c.method === "sendMessage" || c.method === "transcribe").length).toBe(before);
    expect(screen.getByText(/^Too short to transcribe/)).toBeTruthy();
  }
}

class Conn extends Cmd {
  name = "conn";
  constructor(readonly status: ConnStatus) {
    super();
  }
  check = (m: Readonly<Model>) => !m.cmdk && !m.lightbox && !m.recording;
  async apply(m: Model, r: Real) {
    const wasBlocked = blocked(m);
    await act(async () => r.api.setConn({ status: this.status, detail: this.status === "connected" ? undefined : `fault ${this.status}` }));
    if (this.status !== "connected") cov.fault(this.status, false);
    else if (wasBlocked || m.conn === "reconnecting") cov.fault(m.conn, true);
    m.conn = this.status;
  }
  toString = () => `conn(${this.status})`;
}

/** A fault and its recovery in one step: the state shows, then clears. */
class FaultRecover extends Cmd {
  name = "conn";
  constructor(readonly status: ConnStatus) {
    super();
  }
  check = (m: Readonly<Model>) => !m.cmdk && !m.lightbox && !m.recording && m.conn === "connected";
  async apply(m: Model, r: Real) {
    await act(async () => r.api.setConn({ status: this.status, detail: `fault ${this.status}` }));
    m.conn = this.status;
    await settle();
    await check(m, r);
    await act(async () => r.api.setConn({ status: "connected", detail: undefined }));
    m.conn = "connected";
    cov.fault(this.status, true);
  }
  toString = () => `fault(${this.status})`;
}

class RawHtml extends Cmd {
  name = "html";
  check = () => true;
  async apply(_m: Model, r: Real) {
    await act(async () => void r.api.say(1, "bot:cos", HTML));
  }
}

const commands = [
  fc.constant(new Esc()),
  fc.constant(new Pill()),
  fc.constant(new Expand()),
  fc.constant(new Dock()),
  fc.constant(new OpenThread()),
  fc.constant(new Cmdk()),
  fc.constantFrom(1 as const, 2 as const, 3 as const).map((c) => new Pick(c)),
  fc.stringMatching(/^[a-z ]{1,6}$/).map((t) => new Type(t)),
  fc.constant(new Send()),
  fc.constant(new Restart()),
  fc.integer({ min: 1, max: 3 }).map((n) => new Press(n)),
  fc.constant(new OpenLightbox()),
  // One slot for both voice steps keeps the other commands' odds as they were.
  fc.constantFrom<Cmd>(new Record(), new StopVoice()),
  fc
    .constantFrom<ConnStatus>("offline", "unauthorized", "client_too_old", "server_too_old", "reconnecting", "connected", "connected")
    .map((s) => new Conn(s)),
  fc
    .constantFrom<ConnStatus>("offline", "unauthorized", "client_too_old", "server_too_old", "reconnecting")
    .map((s) => new FaultRecover(s)),
  fc.constant(new RawHtml()),
];

describe("ChatSurface in the companion (MBT)", () => {
  it(
    "matches the model over generated sequences",
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, commands, { maxCommands: 14 }), async (cmds) => {
          cov.sequence();
          const api = new MockApi();
          seed(api);
          const real: Real = { api, app: mountApp(api) };
          const model: Model = { form: "focus", lastFloat: "focus", chat: 1, thread: false, cmdk: false, lightbox: false, recording: false, conn: "connected", drafts: new Map() };
          await settle();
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
