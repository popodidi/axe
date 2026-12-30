// @vitest-environment jsdom
/**
 * Voice input in the real renderer on a MockApi and a fake microphone
 * (task 3671): the recording state is unmistakable (live dot, meter, time,
 * Cancel and Done in place of the text field), nothing is ever sent by
 * voice input itself (the transcript lands in the field and only the
 * normal send posts it), Cancel and Esc drop the recording, a recording
 * under a second or with no sound is never transcribed, and the voice
 * options (microphone, language) are remembered and used.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp, setComposerValue, settle } from "../test/render";
import { NO_SOUND, NO_SPEECH, TOO_SHORT } from "./components/composer";
import { elapsedText } from "./components/voice";
import { reloadVoicePrefs, VOICE_PREFS_KEY } from "./voice-prefs";
import { AUTO_STOP_MS, MAX_VOICE_MS } from "../shared/voice";

const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const strip = () => screen.queryByTestId("voice-strip");
const sends = (api: MockApi) => api.calls.filter((c) => c.method === "sendMessage");
const transcribes = (api: MockApi) => api.calls.filter((c) => c.method === "transcribe");

let t = Date.parse("2026-12-16T09:00:00Z");
const advance = (ms: number) => {
  t += ms;
  vi.setSystemTime(t);
};

async function ready(api = new MockApi()) {
  const app = mountApp(api);
  await eventually(() => expect(composer()).toBeTruthy());
  await settle();
  return { api, ...app };
}

async function startRecording() {
  fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
  await eventually(() => expect(screen.getByRole("button", { name: "Stop and transcribe" }).hasAttribute("disabled")).toBe(false));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t);
  localStorage.clear();
  reloadVoicePrefs();
});
afterEach(() => vi.useRealTimers());

describe("voice input: recording state", () => {
  it("idle shows the microphone and its options; recording replaces the field with a live strip", async () => {
    const { hud } = await ready();
    expect(screen.getByRole("button", { name: "Voice input options" })).toBeTruthy();
    expect(strip()).toBeNull();
    await startRecording();
    const s = strip()!;
    expect(s.dataset.voice).toBe("recording");
    expect(s.hasAttribute("data-axe-layer")).toBe(true);
    expect(s.closest("[data-voice]")?.getAttribute("data-voice")).toBe("recording");
    expect(s.querySelector("[data-live]")).toBeTruthy();
    expect(within(s).getByTestId("voice-meter").children.length).toBeGreaterThan(10);
    expect(within(s).getByRole("button", { name: "Cancel voice input" })).toBeTruthy();
    expect(composer().hidden).toBe(true);
    expect(screen.queryByRole("button", { name: "Start voice input" })).toBeNull();
    expect(hud.getState().recording).toBe(true);
    advance(7_400);
    await eventually(() => expect(within(strip()!).getByRole("status").getAttribute("aria-label")).toBe("Recording 0:07"));
    expect(strip()!.textContent).toContain("0:07");
  });

  it("formats elapsed time as m:ss", () => {
    expect([0, 999, 7_400, 65_000, 300_000].map(elapsedText)).toEqual(["0:00", "0:00", "0:07", "1:05", "5:00"]);
  });
});

describe("voice input: nothing is sent without review", () => {
  it("Done puts the transcript in the field after the draft; only Enter sends it, once", async () => {
    const { api, mic, user } = await ready();
    api.transcript = "please ship it";
    await setComposerValue(user, composer(), "Note:");
    await startRecording();
    advance(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(strip()).toBeNull());
    expect(composerValue(composer())).toBe("Note: please ship it");
    expect(composer().hidden).toBe(false);
    expect(transcribes(api)).toEqual([{ method: "transcribe", args: ["audio/webm;codecs=opus", 7, "auto", "sensevoice-small"] }]);
    expect(mic.ended).toEqual(["stopped"]);
    await settle();
    expect(sends(api)).toEqual([]);
    // The draft on disk has the transcript, as if typed.
    expect([...api.disk.values()]).toContain("Note: please ship it");
    fireEvent.keyDown(composer(), { key: "Enter" });
    await eventually(() => expect(sends(api).length).toBe(1));
    expect((sends(api)[0].args[0] as { text: string; attachments: unknown[] }).text).toBe("Note: please ship it");
    expect((sends(api)[0].args[0] as { attachments: unknown[] }).attachments).toEqual([]);
  });

  it("Cancel discards the recording: nothing transcribed, nothing sent, draft kept", async () => {
    const { api, mic, hud, user } = await ready();
    await setComposerValue(user, composer(), "keep me");
    await startRecording();
    advance(3_000);
    fireEvent.click(screen.getByRole("button", { name: "Cancel voice input" }));
    await eventually(() => expect(strip()).toBeNull());
    await settle();
    expect(mic.ended).toEqual(["cancelled"]);
    expect(transcribes(api)).toEqual([]);
    expect(sends(api)).toEqual([]);
    expect(composerValue(composer())).toBe("keep me");
    expect(hud.getState().recording).toBe(false);
  });

  it("Esc cancels a recording the same way", async () => {
    const { api, mic } = await ready();
    await startRecording();
    advance(3_000);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await eventually(() => expect(strip()).toBeNull());
    await settle();
    expect(mic.ended).toEqual(["cancelled"]);
    expect(transcribes(api)).toEqual([]);
    expect(sends(api)).toEqual([]);
  });

  it("cancelling while transcribing drops the late transcript", async () => {
    const { api } = await ready();
    api.holding.add("transcribe");
    await startRecording();
    advance(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(strip()?.dataset.voice).toBe("transcribing"));
    expect(within(strip()!).getByRole("status").textContent).toContain("Transcribing…");
    fireEvent.click(screen.getByRole("button", { name: "Cancel transcription" }));
    await eventually(() => expect(strip()).toBeNull());
    await act(async () => api.release());
    await settle();
    expect(composerValue(composer())).toBe("");
    expect(sends(api)).toEqual([]);
  });

  it("stops by itself before the engine's five-minute limit and still sends nothing", async () => {
    const { api, mic } = await ready();
    api.transcript = "a long one";
    await startRecording();
    advance(AUTO_STOP_MS + 100);
    await eventually(() => expect(composerValue(composer())).toBe("a long one"));
    expect(mic.ended).toEqual(["stopped"]);
    expect(AUTO_STOP_MS).toBeLessThan(MAX_VOICE_MS);
    await settle();
    expect(sends(api)).toEqual([]);
  });

  it("a recording under a second is dropped before transcription", async () => {
    const { api, mic } = await ready();
    await startRecording();
    advance(600);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(screen.getByText(TOO_SHORT)).toBeTruthy());
    expect(strip()).toBeNull();
    expect(mic.ended).toEqual(["cancelled"]);
    expect(transcribes(api)).toEqual([]);
    expect(sends(api)).toEqual([]);
    expect(composerValue(composer())).toBe("");
  });

  it("a recording with no sound is dropped before transcription", async () => {
    const { api, mic } = await ready();
    mic.level = 0;
    await startRecording();
    advance(4_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(screen.getByText(NO_SOUND)).toBeTruthy());
    expect(transcribes(api)).toEqual([]);
    expect(sends(api)).toEqual([]);
  });

  it("no speech heard adds nothing and sends nothing", async () => {
    const { api, user } = await ready();
    api.transcript = "";
    await setComposerValue(user, composer(), "draft");
    await startRecording();
    advance(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(screen.getByText(NO_SPEECH)).toBeTruthy());
    expect(transcribes(api).length).toBe(1);
    expect(composerValue(composer())).toBe("draft");
    expect(sends(api)).toEqual([]);
  });

  it("a failed transcription shows the error and keeps the draft", async () => {
    const { api, user } = await ready();
    api.failing.set("transcribe", { status: 500, error: "Transcription failed: the speech engine exited" });
    await setComposerValue(user, composer(), "draft");
    await startRecording();
    advance(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(screen.getByRole("alert").textContent).toContain("speech engine exited"));
    expect(composerValue(composer())).toBe("draft");
    expect(sends(api)).toEqual([]);
  });

  it("a refused microphone says where to allow it", async () => {
    const { api, mic } = await ready();
    mic.fail = new DOMException("denied", "NotAllowedError");
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await eventually(() => expect(screen.getByRole("alert").textContent).toContain("Privacy & Security > Microphone"));
    expect(strip()).toBeNull();
    expect(sends(api)).toEqual([]);
  });

  it("holding Alt+Space records and releasing it transcribes into the field, unsent", async () => {
    const { api } = await ready();
    api.transcript = "held talk";
    fireEvent.keyDown(composer(), { code: "Space", key: " ", altKey: true });
    await eventually(() => expect(strip()?.dataset.voice).toBe("recording"));
    advance(1_500);
    fireEvent.keyUp(window, { code: "Space", key: " " });
    await eventually(() => expect(composerValue(composer())).toBe("held talk"));
    await settle();
    expect(sends(api)).toEqual([]);
  });
});

describe("voice input options", () => {
  it("lists the microphones and languages, remembers the choice and records with it", async () => {
    const { api, mic, user, unmount } = await ready();
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual([
      "SenseVoice Small",
      "System default",
      "MacBook Pro Microphone",
      "USB Audio Interface",
      "Detect automatically",
      "English",
      "中文 (Mandarin)",
      "粵語 (Cantonese)",
      "日本語",
      "한국어",
    ]);
    expect(within(menu).getByRole("menuitemradio", { name: "System default" }).getAttribute("aria-checked")).toBe("true");
    await user.click(within(menu).getByRole("menuitemradio", { name: "USB Audio Interface" }));
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: "粵語 (Cantonese)" }));
    expect(JSON.parse(localStorage.getItem(VOICE_PREFS_KEY)!)).toMatchObject({ deviceId: "mic-usb", language: "yue" });

    await startRecording();
    advance(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await eventually(() => expect(strip()).toBeNull());
    expect(mic.starts).toEqual(["mic-usb"]);
    expect(transcribes(api)[0].args[2]).toBe("yue");

    // A restart reads the same choice back.
    unmount();
    reloadVoicePrefs();
    const again = await ready(api);
    await again.user.click(screen.getByRole("button", { name: "Voice input options" }));
    const m2 = await screen.findByRole("menu");
    expect(within(m2).getByRole("menuitemradio", { name: "USB Audio Interface" }).getAttribute("aria-checked")).toBe("true");
    expect(within(m2).getByRole("menuitemradio", { name: "粵語 (Cantonese)" }).getAttribute("aria-checked")).toBe("true");
  });

  it("a remembered microphone that is unplugged falls back to the default and says so", async () => {
    localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify({ deviceId: "mic-gone", language: "en" }));
    reloadVoicePrefs();
    const { mic } = await ready();
    await startRecording();
    expect(mic.starts).toEqual(["mic-gone"]);
    expect(screen.getByText(/chosen microphone is not connected/)).toBeTruthy();
  });

  it("unlabelled microphones (before access is allowed) get numbered names", async () => {
    const { mic, user } = await ready();
    mic.setMics([{ id: "a", label: "" }, { id: "b", label: "" }]);
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: "Microphone 2" })).toBeTruthy();
  });
});
