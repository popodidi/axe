// @vitest-environment jsdom
/**
 * Model-based test of voice input in the composer (task 3671): generated
 * sequences of typing, recording, waiting, Done, Cancel, Esc, sending and
 * the faults a microphone and the engine produce (silence, no speech, a
 * failed transcription). The model predicts the field's text, the strip,
 * every transcription and every send; the invariant that matters most is
 * that a send happens only on the user's own send, with the text shown.
 */
import { fireEvent, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { MIN_VOICE_MS } from "../shared/voice";
import { MockApi, type FakeMic } from "../test/mock-api";
import { COMMAND, SEED, composerValue, eventually, mountApp, setComposerValue, settle } from "../test/render";
import { NO_SOUND, NO_SPEECH, TOO_SHORT } from "./components/composer";
import { reloadVoicePrefs } from "./voice-prefs";

type Model = {
  draft: string;
  /** Only inside a Record step: the strip is up. */
  recording: boolean;
  heard: string;
  level: number;
  failing: boolean;
  sent: string[];
  transcribed: number;
  note: string;
};
type Real = { api: MockApi; mic: FakeMic };

const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("voice-input", {
  states: ["idle", "recording"],
  transitions: ["type", "start", "done", "cancel", "esc", "send", "heard", "level", "fail"],
  guards: ["done:long_enough", "done:sound", "done:speech"],
  invariants: ["field_text", "strip", "sends_only_on_send", "transcribe_count", "note"],
  faults: ["silence", "no_speech", "engine_error"],
});

let clock = Date.parse("2026-12-16T09:00:00Z");
const field = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const count = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).length;

async function check(m: Model, r: Real) {
  await eventually(() => expect(!!screen.queryByTestId("voice-strip")).toBe(m.recording));
  cov.invariant("strip");
  if (!m.recording) {
    await eventually(() => expect(composerValue(field())).toBe(m.draft));
    cov.invariant("field_text");
  }
  expect(r.api.calls.filter((c) => c.method === "sendMessage").map((c) => (c.args[0] as { text: string }).text)).toEqual(m.sent);
  cov.invariant("sends_only_on_send");
  expect(count(r.api, "transcribe")).toBe(m.transcribed);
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

/** One recording: start, check the live strip, hold for `ms`, then Done,
 * Cancel or Esc. */
class Record extends Cmd {
  name: string;
  constructor(
    readonly ms: number,
    readonly end: "done" | "cancel" | "esc",
  ) {
    super();
    this.name = end;
  }
  check = () => true;
  async apply(m: Model, r: Real) {
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await eventually(() => expect(screen.getByRole("button", { name: "Stop and transcribe" }).hasAttribute("disabled")).toBe(false));
    m.recording = true;
    m.note = "";
    await check(m, r);
    cov.transition("idle", "start", "recording");
    clock += this.ms;
    vi.setSystemTime(clock);
    m.recording = false;
    if (this.end === "esc") return void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    if (this.end === "cancel") return void fireEvent.click(screen.getByRole("button", { name: "Cancel voice input" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    const long = this.ms >= MIN_VOICE_MS;
    cov.guard("done:long_enough", long);
    if (!long) return void (m.note = TOO_SHORT);
    const sound = m.level > 0;
    cov.guard("done:sound", sound);
    if (!sound) return void ((m.note = NO_SOUND), cov.fault("silence", true));
    m.transcribed++;
    if (m.failing) {
      cov.fault("engine_error", true);
      await eventually(() => expect(screen.getByRole("alert").textContent).toContain("engine down"));
      return;
    }
    cov.guard("done:speech", !!m.heard);
    if (!m.heard) return void ((m.note = NO_SPEECH), cov.fault("no_speech", true));
    m.draft = m.draft && !/\s$/.test(m.draft) ? `${m.draft} ${m.heard}` : m.draft + m.heard;
  }
  toString = () => `record(${this.ms}, ${this.end})`;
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
    if (this.on) r.api.failing.set("transcribe", { status: 500, error: "Transcription failed: engine down" });
    else r.api.failing.delete("transcribe");
    m.failing = this.on;
  }
  toString = () => `fail(${this.on})`;
}

const commands = [
  fc.stringMatching(/^[a-z]{1,5} ?$/).map((t) => new Type(t)),
  fc.tuple(fc.constantFrom(300, 900, 1500, 4000), fc.constantFrom<"done" | "cancel" | "esc">("done", "done", "done", "cancel", "esc")).map(([ms, end]) => new Record(ms, end)),
  // Extra completed recordings so downstream guards (sound, speech) and faults
  // (silence, no_speech, engine_error) stay reliably covered on fresh seeds.
  fc.constantFrom(900, 1500, 4000).map((ms) => new Record(ms, "done")),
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
        fc.asyncProperty(mbtCommands(config, commands, { maxCommands: 16, size: "+2" }), async (cmds) => {
          cov.sequence();
          vi.setSystemTime(clock);
          localStorage.clear();
          reloadVoicePrefs();
          const api = new MockApi();
          const app = mountApp(api);
          await eventually(() => expect(field()).toBeTruthy());
          await settle();
          const real: Real = { api, mic: app.mic };
          const model: Model = { draft: "", recording: false, heard: api.transcript, level: app.mic.level, failing: false, sent: [], transcribed: 0, note: "" };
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
