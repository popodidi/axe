// @vitest-environment jsdom
/**
 * Model-based test of voice input in the composer (task 3671): generated
 * sequences of typing, recording, waiting, Stop, Send, Enter, Cancel, Esc,
 * leaving the chat, closing the window, and the faults a microphone and the
 * engine produce (silence, no speech, a failed transcription, a helper that
 * dies, a result that comes too late), with a model that gives live text and
 * with one that does not. The model predicts the field's text, the live
 * words, the strip, every transcription and every send. The invariants that
 * matter most: a send happens only on the user's own send, and live words are
 * neither draft nor saved until they are final.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NO_SPEECH } from "@axe-os/client-core";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { PARAKEET } from "../shared/stt";
import { MIN_VOICE_MS } from "../shared/voice";
import { MockApi, type FakeMic } from "../test/mock-api";
import { COMMAND, SEED, composerValue, eventually, liveText, mountApp, setComposerValue, settle } from "../test/render";
import { NO_SOUND, TOO_SHORT } from "./components/composer";
import { reloadVoicePrefs } from "./voice-prefs";

type Model = {
  draft: string;
  /** Only inside a Record step: the strip is up. */
  recording: boolean;
  /** The model gives live text (Parakeet). */
  live: boolean;
  /** The live words on screen. */
  words: string;
  heard: string;
  level: number;
  failing: boolean;
  sent: string[];
  /** Whole recordings transcribed, and live ones ended for their text. */
  transcribed: number;
  ended: number;
  note: string;
};
type Real = { api: MockApi; mic: FakeMic; hud: ReturnType<typeof mountApp>["hud"] };
/** How a recording ends; `late`: Esc while the text is still on its way. */
type End = "done" | "send" | "enter" | "cancel" | "esc" | "chat" | "close" | "late";


const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("voice-input", {
  states: ["idle", "recording"],
  transitions: ["type", "start", "done", "voice-send", "voice-enter", "cancel", "esc", "chat", "close", "late", "send", "heard", "level", "fail"],
  guards: ["done:long_enough", "done:sound", "done:speech", "live"],
  invariants: ["field_text", "live_text", "live_not_saved", "strip", "sends_only_on_send", "transcribe_count", "note"],
  faults: ["silence", "no_speech", "engine_error", "helper_crash", "late_result"],
});

let clock = Date.parse("2026-12-16T09:00:00Z");
const field = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const count = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).length;

async function check(m: Model, r: Real) {
  await eventually(() => expect(!!screen.queryByTestId("voice-strip")).toBe(m.recording));
  cov.invariant("strip");
  await eventually(() => expect(composerValue(field())).toBe(m.draft));
  cov.invariant("field_text");
  await eventually(() => expect(liveText(field())).toBe(m.words));
  cov.invariant("live_text");
  if (m.words && !m.draft.includes(m.words)) expect([...r.api.disk.values()].join("\n")).not.toContain(m.words);
  cov.invariant("live_not_saved");
  expect(r.api.calls.filter((c) => c.method === "sendMessage").map((c) => (c.args[0] as { text: string }).text)).toEqual(m.sent);
  cov.invariant("sends_only_on_send");
  expect(count(r.api, "transcribe")).toBe(m.transcribed);
  expect(count(r.api, "endLive")).toBe(m.ended);
  cov.invariant("transcribe_count");
  if (m.note) expect(screen.getByText(m.note)).toBeTruthy();
  cov.invariant("note");
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = m.recording ? "recording" : "idle";
    await this.apply(m, r);
    await settle();
    cov.transition(from, this.name, m.recording ? "recording" : "idle");
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class Type extends Cmd {
  name = "type";
  constructor(readonly text: string) {
    super();
  }
  check = () => true;
  async apply(m: Model) {
    await setComposerValue(null, field(), m.draft + this.text);
    m.draft += this.text;
    m.note = "";
  }
  toString = () => `type(${JSON.stringify(this.text)})`;
}

/** One recording: start, check the strip and the live words, hold for `ms`,
 * then one of the ways it ends. */
class Record extends Cmd {
  name: string;
  constructor(
    readonly ms: number,
    readonly end: End,
    readonly words = "",
    readonly crash = false,
  ) {
    super();
    this.name = end === "send" || end === "enter" ? `voice-${end}` : end;
  }
  check = () => true;
  async apply(m: Model, r: Real) {
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await eventually(() => expect(screen.getByRole("button", { name: "Stop and edit" }).hasAttribute("disabled")).toBe(false));
    m.recording = true;
    m.note = "";
    await settle();
    const id = r.api.live?.id;
    cov.guard("live", m.live);
    expect(!!id).toBe(m.live);
    if (m.live) {
      await act(async () => r.api.hears("", this.words));
      m.words = this.words;
      if (this.crash) {
        await act(async () => r.api.liveCrash());
        cov.fault("helper_crash", true);
      }
    }
    await check(m, r);
    cov.transition("idle", "start", "recording");
    clock += this.ms;
    vi.setSystemTime(clock);
    m.recording = false;
    m.words = "";
    await this.finish(m, r);
    await settle();
    // A word that comes after the end shows nowhere.
    if (id) await act(async () => r.api.hears("too late", "", id));
  }
  private async finish(m: Model, r: Real) {
    const press = (name: string) => void fireEvent.click(screen.getByRole("button", { name }));
    const esc = () => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    const words = m.live ? this.words : "";
    const add = (heard: string) => (m.draft = m.draft && !/\s$/.test(m.draft) ? `${m.draft} ${heard}` : m.draft + heard);
    if (this.end === "esc") return esc();
    if (this.end === "cancel") return press("Cancel voice input");
    if (this.end === "close") return act(async () => r.api.closeWindow());
    if (this.end === "chat") {
      const { chatId, setChat } = r.hud.getState();
      await act(async () => setChat(2));
      await eventually(() => expect(screen.queryByTestId("voice-strip")).toBeNull());
      await settle();
      expect(liveText(field())).toBe("");
      return act(async () => setChat(chatId));
    }
    const long = this.ms >= MIN_VOICE_MS;
    const sound = m.level > 0;
    const whole = !m.live || this.crash;
    if (this.end === "late") for (const c of ["transcribe", "endLive"]) r.api.holding.add(c);
    if (this.end === "send") press("Send");
    else if (this.end === "enter") fireEvent.keyDown(field(), { key: "Enter" });
    else press("Stop and edit");
    cov.guard("done:long_enough", long);
    if (!long) return void ((m.note = TOO_SHORT), r.api.holding.clear());
    cov.guard("done:sound", sound);
    if (!sound) r.api.holding.clear();
    if (!sound) return void ((m.note = NO_SOUND), cov.fault("silence", true));
    if (whole) m.transcribed++;
    else m.ended++;
    if (this.end === "late") {
      await eventually(() => expect(count(r.api, whole ? "transcribe" : "endLive")).toBe(whole ? m.transcribed : m.ended));
      expect(screen.getByTestId("voice-strip").dataset.voice).toBe("transcribing");
      esc();
      r.api.holding.clear();
      await act(async () => r.api.release());
      cov.fault("late_result", true);
      return;
    }
    if (m.failing) {
      // A live recording gets a second try with the whole of it.
      if (!whole) m.transcribed++;
      cov.fault("engine_error", true);
      await eventually(() => expect(screen.getByRole("alert").textContent).toContain("engine down"));
      if (words) add(words);
      return;
    }
    cov.guard("done:speech", !!m.heard);
    if (!m.heard) return void ((m.note = NO_SPEECH), cov.fault("no_speech", true));
    add(m.heard);
    if (this.end === "done") return;
    await eventually(() => expect(count(r.api, "sendMessage")).toBe(m.sent.length + 1));
    m.sent.push(m.draft);
    m.draft = "";
  }
  toString = () => `record(${this.ms}, ${this.end}, ${JSON.stringify(this.words)}${this.crash ? ", crash" : ""})`;
}

class Send extends Cmd {
  name = "send";
  check = (m: Readonly<Model>) => !!m.draft.trim();
  async apply(m: Model, r: Real) {
    const before = count(r.api, "sendMessage");
    fireEvent.keyDown(field(), { key: "Enter" });
    await eventually(() => expect(count(r.api, "sendMessage")).toBe(before + 1));
    m.sent.push(m.draft);
    m.draft = "";
    m.note = "";
  }
}

class Heard extends Cmd {
  name = "heard";
  constructor(readonly text: string) {
    super();
  }
  check = () => true;
  async apply(m: Model, r: Real) {
    r.api.transcript = this.text;
    m.heard = this.text;
  }
  toString = () => `heard(${JSON.stringify(this.text)})`;
}

class Level extends Cmd {
  name = "level";
  constructor(readonly level: number) {
    super();
  }
  // The level of a whole recording (steps run between recordings).
  check = () => true;
  async apply(m: Model, r: Real) {
    r.mic.level = this.level;
    m.level = this.level;
  }
  toString = () => `level(${this.level})`;
}

class Fail extends Cmd {
  name = "fail";
  constructor(readonly on: boolean) {
    super();
  }
  check = () => true;
  async apply(m: Model, r: Real) {
    for (const c of ["transcribe", "endLive"])
      if (this.on) r.api.failing.set(c, { status: 500, error: "Transcription failed: engine down" });
      else r.api.failing.delete(c);
    m.failing = this.on;
  }
  toString = () => `fail(${this.on})`;
}

const commands = [
  fc.stringMatching(/^[a-z]{1,5} ?$/).map((t) => new Type(t)),
  fc
    .tuple(
      fc.constantFrom(300, 900, 1500, 4000),
      fc.constantFrom<End>("done", "done", "send", "enter", "cancel", "esc", "chat", "close", "late"),
      fc.constantFrom("", "uh live words", "so far"),
      fc.nat({ max: 3 }),
    )
    .map(([ms, end, words, n]) => new Record(ms, end, words, n === 0)),
  // Extra completed recordings so downstream guards (sound, speech) and faults
  // (silence, no_speech, engine_error) stay reliably covered on fresh seeds.
  fc.tuple(fc.constantFrom(900, 1500, 4000), fc.constantFrom<End>("done", "send")).map(([ms, end]) => new Record(ms, end, "as you speak")),
  fc.constant(new Send()),
  fc.constantFrom("ship it", "", "", "hello world").map((t) => new Heard(t)),
  fc.constantFrom(0, 0.5, 0.5).map((l) => new Level(l)),
  fc.boolean().map((on) => new Fail(on)),
];

beforeAll(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterAll(() => vi.useRealTimers());

describe("voice input (MBT)", () => {
  it(
    "sends only on the user's send, with the reviewed text",
    async () => {
      await runMbt(
        fc.asyncProperty(fc.boolean(), mbtCommands(config, commands, { maxCommands: 16, size: "+2" }), async (live, cmds) => {
          cov.sequence();
          vi.setSystemTime(clock);
          localStorage.clear();
          reloadVoicePrefs();
          const api = new MockApi();
          if (live) api.parakeetMac(PARAKEET);
          const app = mountApp(api);
          await eventually(() => expect(field()).toBeTruthy());
          await settle();
          const real: Real = { api, mic: app.mic, hud: app.hud };
          const model: Model = { draft: "", recording: false, live, words: "", heard: api.transcript, level: app.mic.level, failing: false, sent: [], transcribed: 0, ended: 0, note: "" };
          await check(model, real);
          await fc.asyncModelRun(() => ({ model, real }), cmds);
          app.unmount();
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
