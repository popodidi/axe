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
 * a send), that an item opened from the canvas, or by a notification clicked
 * in any state, opens in the Preview Modal once and never adds a pane (⌘ does),
 * a notification waiting for the connection and surviving a restart, and
 * closing ⌘K; the form, chat and thread surviving a restart (open layers do not), that a bot-to-bot chat never has a composer, that a thread never
 * offers Reply in thread, that a bot button sends one press however often
 * it is clicked, and that message text never becomes HTML.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { ConnStatus } from "../shared/ipc";
import { MockApi } from "../test/mock-api";
import { COMMAND, SEED, composerValue, eventually, mountApp, setComposerValue, settle } from "../test/render";
import { createWorkspaceStore } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

type Form = "hidden" | "full" | "side";
type Model = {
  form: Form;
  lastExpanded: "full" | "side";
  chat: 1 | 2 | 3;
  thread: boolean;
  /** The open thread is a draft (Reply in thread, nothing sent): never saved. */
  threadDraft: boolean;
  cmdk: boolean;
  preview: boolean;
  recording: boolean;
  conn: ConnStatus;
  /** A clicked notification's item, waiting for the connection. */
  target: boolean;
  /** Canvas panes; the first is the doc whose link `CanvasLink` clicks. */
  panes: number;
  drafts: Map<number, string>;
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp> };

const TASK_LINK = "Linked task";

const config = mbtConfig({ cases: 100, seed: SEED });
const cov = new Coverage("chat-surface", {
  states: ["hidden", "full", "side", "thread", "cmdk", "preview", "recording", "blocked", "waiting"],
  transitions: ["esc", "toggle_visibility", "toggle_layout", "thread", "cmdk", "pick", "type", "send", "restart", "press", "preview", "canvas_link", "notification", "chat_notification", "record", "stop_voice", "conn", "html"],
  guards: ["press:single_submit"],
  invariants: ["form", "layers", "drafts_on_disk", "readonly_no_composer", "thread_no_reply_action", "no_raw_html", "composer_shows_draft", "panes", "opens_once"],
  faults: ["offline", "unauthorized", "client_too_old", "server_too_old", "reconnecting"],
});

const blocked = (m: Model) => ["offline", "unauthorized", "client_too_old", "server_too_old"].includes(m.conn);
const open = (m: Model) => m.form !== "hidden";
const surface = (m: Model) => open(m) && !blocked(m);
const stateOf = (m: Model) =>
  m.target ? "waiting" : blocked(m) ? "blocked" : m.preview ? "preview" : m.cmdk ? "cmdk" : m.recording ? "recording" : m.thread ? "thread" : m.form;
const key = (chat: number) => `this-mac\u0000owner\u0000${chat}`;
const HTML = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script> **bold**';

function seed(api: MockApi) {
  api.docs.set("guides/canvas.md", { path: "guides/canvas.md", version: "1".repeat(40), kind: "file", updated_at: "2026-12-18T08:00:00Z", content: `# Canvas\n\n[${TASK_LINK}](task:412)\n` });
  const ws = createWorkspaceStore();
  ws.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "guides/canvas.md" } });
  api.setWorkspace(ws.getState().serialize());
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
    expect(!!screen.queryByTestId("preview-modal")).toBe(m.preview);
    expect(!!screen.queryByTestId("voice-strip")).toBe(m.recording);
    if (!blocked(m)) expect(!!hud().querySelector('[data-pane="thread"]')).toBe(m.thread);
    expect(document.querySelectorAll("[data-axe-layer]").length).toBe(+m.cmdk + +m.preview + +m.recording);
  });
  cov.invariant("layers");
  expect(!!r.api.openTarget).toBe(m.target);
  cov.invariant("opens_once");
  expect(document.querySelectorAll('[data-pane-id][data-widget-id]').length).toBe(m.panes);
  cov.invariant("panes");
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
    // A control's tooltip opens at once on keyboard focus (focus returned
    // to a thread's opener, by input modality) and Esc dismisses only it
    // (@axe-os/ui Tooltip): every other layer and the form stay.
    const tip = !m.preview && !m.cmdk && !!document.querySelector('[role="tooltip"]');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    if (tip) {
      await eventually(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
      return;
    }
    if (m.preview) m.preview = false;
    else if (m.cmdk) m.cmdk = false;
    else if (m.recording) m.recording = false;
    else if (m.form === "hidden") return;
    else if (m.thread) m.thread = false;
    else if (m.form === "side") return;
    else m.form = m.lastExpanded = "side";
  }
}

class ToggleVisibility extends Cmd {
  name = "toggle_visibility";
  check = (m: Readonly<Model>) => !m.cmdk && !m.preview;
  async apply(m: Model) {
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", ctrlKey: true });
    if (m.form !== "hidden") {
      m.form = "hidden";
    } else {
      m.form = m.lastExpanded;
    }
  }
}

class ToggleLayout extends Cmd {
  name = "toggle_layout";
  check = (m: Readonly<Model>) => !m.cmdk && !m.preview;
  async apply(m: Model) {
    fireEvent.keyDown(document.body, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
    m.form = m.lastExpanded = m.form === "full" ? "side" : "full";
  }
}

class OpenThread extends Cmd {
  name = "thread";
  check = (m: Readonly<Model>) => surface(m) && m.chat === 1 && !m.thread && !m.cmdk && !m.preview && !m.recording;
  async apply(m: Model, r: Real) {
    const msg = rootMessage()!;
    const pill = [...msg.querySelectorAll("button")].find((b) => /replies|reply$/.test(b.textContent ?? "") && b.textContent?.startsWith("↳"));
    const action = [...msg.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Reply in thread");
    await r.app.user.click(pill ?? action!);
    m.thread = true;
    m.threadDraft = !pill;
  }
}

class Cmdk extends Cmd {
  name = "cmdk";
  check = (m: Readonly<Model>) => !m.preview;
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
    // Plain ⌘K chat selection navigates main chat and reveals chat if hidden.
    if (m.form === "hidden") m.form = m.lastExpanded;
    // Leaving the chat drops a recording in progress (composer.tsx).
    if (this.chat !== m.chat) m.recording = false;
    m.chat = this.chat;
    m.thread = false;
  }
  toString = () => `pick(${this.chat})`;
}

class Type extends Cmd {
  name = "type";
  constructor(readonly text: string) {
    super();
  }
  check = (m: Readonly<Model>) => surface(m) && !m.cmdk && !m.preview && !m.recording;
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
  check = (m: Readonly<Model>) => surface(m) && m.chat !== 3 && !m.cmdk && !m.preview && !m.recording && !!m.drafts.get(m.chat)?.trim();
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
    // Form, chat and thread come back (task 4157); open layers do not.
    Object.assign(m, { thread: m.thread && !m.threadDraft, threadDraft: false, cmdk: false, preview: false, recording: false });
  }
}

class Press extends Cmd {
  name = "press";
  constructor(readonly clicks: number) {
    super();
  }
  check = (m: Readonly<Model>) => surface(m) && m.chat === 1 && !m.cmdk && !m.preview && !m.recording;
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

class OpenPreview extends Cmd {
  name = "preview";
  check = (m: Readonly<Model>) => surface(m) && m.chat === 1 && !m.cmdk && !m.preview && !m.recording;
  async apply(m: Model, r: Real) {
    await r.app.user.click(screen.getAllByRole("button", { name: "Open image shot.png" })[0]);
    // Normal click in chat opens the shared Preview Modal without altering form/canvas layout.
    m.preview = true;
  }
}

/** The link in the canvas doc: a click previews it, ⌘-click adds a pane. */
class CanvasLink extends Cmd {
  name = "canvas_link";
  constructor(readonly pane: boolean) {
    super();
  }
  // Full chat covers the canvas; four panes are plenty for a jsdom layout.
  check = (m: Readonly<Model>) => m.form !== "full" && !blocked(m) && !m.cmdk && !m.preview && !(this.pane && m.panes >= 4);
  async apply(m: Model) {
    const link = await screen.findByRole("link", { name: TASK_LINK });
    fireEvent.click(link, { ctrlKey: this.pane });
    if (this.pane) m.panes++;
    else m.preview = true;
  }
  toString = () => `canvas_link(${this.pane ? "ctrl" : "plain"})`;
}

/** A clicked task notification, in any state: ⌘K closes and the item previews, once connected. */
class Notification extends Cmd {
  name = "notification";
  check = () => true;
  async apply(m: Model, r: Real) {
    await act(async () => r.api.clickNotification({ kind: "ref", ref: "task:412" }));
    m.target = true;
    settleTarget(m);
  }
}

/** A chat one opens at once, connected or not, and replaces a waiting item. */
class ChatNotification extends Cmd {
  name = "chat_notification";
  constructor(readonly chat: 1 | 2) {
    super();
  }
  check = () => true;
  async apply(m: Model, r: Real) {
    await act(async () => r.api.clickNotification({ kind: "chat", chatId: this.chat, threadId: null }));
    m.target = m.cmdk = m.preview = false;
    if (m.form === "hidden") m.form = m.lastExpanded;
    if (this.chat !== m.chat) m.recording = false;
    m.chat = this.chat;
    m.thread = false;
  }
  toString = () => `chat_notification(${this.chat})`;
}

/** The connection is ready: a waiting item opens. */
function settleTarget(m: Model) {
  if (!m.target || m.conn !== "connected") return;
  m.target = m.cmdk = false;
  m.preview = true;
}

class Record extends Cmd {
  name = "record";
  check = (m: Readonly<Model>) => surface(m) && m.chat !== 3 && !m.cmdk && !m.preview && !m.recording;
  async apply(m: Model) {
    fireEvent.keyDown(primaryComposer()!, { code: "Space", key: " ", altKey: true });
    m.recording = true;
  }
}

/** Done right away: under a second, so nothing is transcribed or sent and
 * the draft stays as it was. */
class StopVoice extends Cmd {
  name = "stop_voice";
  check = (m: Readonly<Model>) => surface(m) && m.recording && !m.cmdk && !m.preview;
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
  check = (m: Readonly<Model>) => !m.cmdk && !m.preview && !m.recording;
  async apply(m: Model, r: Real) {
    const wasBlocked = blocked(m);
    await act(async () => r.api.setConn({ status: this.status, detail: this.status === "connected" ? undefined : `fault ${this.status}` }));
    if (this.status !== "connected") cov.fault(this.status, false);
    else if (wasBlocked || m.conn === "reconnecting") cov.fault(m.conn, true);
    m.conn = this.status;
    settleTarget(m);
  }
  toString = () => `conn(${this.status})`;
}

/** A fault and its recovery in one step: the state shows, then clears. */
class FaultRecover extends Cmd {
  name = "conn";
  constructor(readonly status: ConnStatus) {
    super();
  }
  check = (m: Readonly<Model>) => !m.cmdk && !m.preview && !m.recording && m.conn === "connected";
  async apply(m: Model, r: Real) {
    await act(async () => r.api.setConn({ status: this.status, detail: `fault ${this.status}` }));
    m.conn = this.status;
    await settle();
    await check(m, r);
    await act(async () => r.api.setConn({ status: "connected", detail: undefined }));
    m.conn = "connected";
    settleTarget(m);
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
  fc.constant(new ToggleVisibility()),
  fc.constant(new ToggleLayout()),
  fc.constant(new OpenThread()),
  fc.constant(new Cmdk()),
  fc.constantFrom(1 as const, 2 as const, 3 as const).map((c) => new Pick(c)),
  fc.stringMatching(/^[a-z ]{1,6}$/).map((t) => new Type(t)),
  fc.constant(new Send()),
  fc.constant(new Restart()),
  fc.integer({ min: 1, max: 3 }).map((n) => new Press(n)),
  fc.constant(new OpenPreview()),
  fc.boolean().map((pane) => new CanvasLink(pane)),
  fc.constant(new Notification()),
  fc.constantFrom(1 as const, 2 as const).map((c) => new ChatNotification(c)),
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
          const model: Model = { form: "side", lastExpanded: "side", chat: 1, thread: false, threadDraft: false, cmdk: false, preview: false, recording: false, conn: "connected", target: false, panes: 1, drafts: new Map() };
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
