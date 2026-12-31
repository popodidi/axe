// @vitest-environment jsdom
/**
 * Voice input in the real renderer on a MockApi and a fake microphone
 * (task 3671): the recording state is unmistakable (level meter, Cancel, Stop
 * and Send beside the text field, which stays), Stop puts the transcript in
 * the field and Send sends it once with the rest, Cancel and Esc drop the
 * recording, a recording under a second or with no sound is never
 * transcribed, and the voice options (microphone, language) are remembered
 * and used. With Parakeet the words show while the user speaks and are not
 * part of the draft until they are final.
 */
import { NO_SPEECH } from "@axe-os/client-core";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, liveText, mountApp, setComposerValue, settle } from "../test/render";
import { NO_SOUND, STOPS_SOON, TOO_SHORT } from "./components/composer";
import { reloadVoicePrefs, VOICE_PREFS_KEY } from "./voice-prefs";
import { PARAKEET } from "../shared/stt";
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
  await eventually(() => expect(screen.getByRole("button", { name: "Stop and edit" }).hasAttribute("disabled")).toBe(false));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t);
  localStorage.clear();
  reloadVoicePrefs();
});
afterEach(() => vi.useRealTimers());

describe("voice input: recording state", () => {
  it("idle shows the microphone and its options; recording shows the strip beside the field", async () => {
    const { hud } = await ready();
    expect(screen.getByRole("button", { name: "Voice input options" })).toBeTruthy();
    expect(strip()).toBeNull();
    await startRecording();
    const s = strip()!;
    expect(s.dataset.voice).toBe("recording");
    expect(s.hasAttribute("data-axe-layer")).toBe(true);
    expect(s.closest("[data-composer-row]")?.getAttribute("data-voice")).toBe("recording");
    expect(within(s).getByTestId("voice-meter").children.length).toBe(5);
    expect(within(s).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Cancel voice input", "Stop and edit", "Send"]);
    // One announcement per state, and the field goes on taking keys.
    expect(within(s).getByRole("status").textContent).toBe("Listening…");
    expect(composer().contains(document.activeElement)).toBe(true);
    expect(screen.queryByRole("button", { name: "Start voice input" })).toBeNull();
    expect(hud.getState().recording).toBe(true);
  });

  it("says half a minute ahead that it stops by itself", async () => {
    await ready();
    await startRecording();
    advance(AUTO_STOP_MS - 31_000);
    await new Promise((r) => setTimeout(r, 600));
    expect(screen.queryByText(STOPS_SOON)).toBeNull();
    advance(2_000);
    await eventually(() => expect(screen.getByText(STOPS_SOON)).toBeTruthy());
  });
});

describe("voice input: only the user sends", () => {
  it("Stop puts the transcript in the field after the draft; only Enter sends it, once", async () => {
    const { api, mic, user } = await ready();
    api.transcript = "please ship it";
    await setComposerValue(user, composer(), "Note:");
    await startRecording();
    advance(2_000);
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
    await eventually(() => expect(strip()).toBeNull());
    expect(composerValue(composer())).toBe("Note: please ship it");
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
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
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

const PARAKEET_ON = () => {
  const api = new MockApi();
  api.parakeetMac(PARAKEET);
  return api;
};
const hears = (api: MockApi, fixed: string, text?: string) => act(async () => api.hears(fixed, text));
const called = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args);
const texts = (api: MockApi) => sends(api).map((c) => (c.args[0] as { text: string }).text);
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("voice input: Send", () => {
  for (const [how, go] of [
    ["the button", () => press("Send")],
    ["Enter", () => fireEvent.keyDown(composer(), { key: "Enter" })],
  ] as const)
    it(`${how} sends the typed and the dictated text once, as text`, async () => {
      const { api, user } = await ready();
      api.transcript = "please ship it";
      await setComposerValue(user, composer(), "Note:");
      await startRecording();
      advance(2_000);
      go();
      await eventually(() => expect(texts(api)).toEqual(["Note: please ship it"]));
      await settle();
      expect(texts(api)).toHaveLength(1);
      expect((sends(api)[0].args[0] as { attachments: unknown[] }).attachments).toEqual([]);
      expect(composerValue(composer())).toBe("");
      expect(strip()).toBeNull();
    });

  it("after Stop, while the text is still on its way, sends it when it comes", async () => {
    const { api } = await ready();
    api.transcript = "on its way";
    api.holding.add("transcribe");
    await startRecording();
    advance(2_000);
    press("Stop and edit");
    await eventually(() => expect(strip()?.dataset.voice).toBe("transcribing"));
    fireEvent.keyDown(composer(), { key: "Enter" });
    fireEvent.keyDown(composer(), { key: "Enter" });
    await settle();
    expect(texts(api)).toEqual([]);
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    await act(async () => api.release());
    await eventually(() => expect(texts(api)).toEqual(["on its way"]));
  });

  for (const [what, setup] of [
    ["no speech", (api: MockApi) => void (api.transcript = "")],
    ["a failure", (api: MockApi) => void api.failing.set("transcribe", { status: 500, error: "Transcription failed: engine down" })],
  ] as const)
    it(`${what} sends nothing and keeps the typed text`, async () => {
      const { api, user } = await ready();
      setup(api);
      await setComposerValue(user, composer(), "typed");
      await startRecording();
      advance(2_000);
      press("Send");
      await eventually(() => expect(strip()).toBeNull());
      await settle();
      expect(sends(api)).toEqual([]);
      expect(composerValue(composer())).toBe("typed");
    });
});

describe("voice input: live text", () => {
  it("shows the words after the draft while the user speaks, and only Stop makes them text", async () => {
    const { api, user } = await ready(PARAKEET_ON());
    await setComposerValue(user, composer(), "Note:");
    await startRecording();
    await hears(api, "", "please");
    await hears(api, "Please ship it.", "And then");
    expect(liveText(composer())).toBe("Please ship it. And then");
    expect(composerValue(composer())).toBe("Note:");
    // Screen readers hear the state, not every changing word.
    expect(composer().querySelector("[data-live-text]")!.getAttribute("aria-hidden")).toBe("true");
    expect(within(strip()!).getByRole("status").textContent).toBe("Listening…");
    advance(2_000);
    await settle();
    expect([...api.disk.values()].join()).not.toContain("ship");
    api.transcript = "Please ship it, and then rest.";
    press("Stop and edit");
    await eventually(() => expect(composerValue(composer())).toBe("Note: Please ship it, and then rest."));
    expect(liveText(composer())).toBe("");
    // All of the audio went to the helper, and none of it anywhere else.
    expect(called(api, "endLive")).toEqual([[3202]]);
    expect(transcribes(api)).toEqual([]);
    expect(sends(api)).toEqual([]);
  });

  it("the words stay on screen until the final text is there", async () => {
    const { api } = await ready(PARAKEET_ON());
    api.transcript = "Ship it now.";
    api.holding.add("endLive");
    await startRecording();
    await hears(api, "", "ship it");
    advance(2_000);
    press("Send");
    await eventually(() => expect(strip()?.dataset.voice).toBe("transcribing"));
    expect(liveText(composer())).toBe("ship it");
    await settle();
    expect(sends(api)).toEqual([]);
    await act(async () => api.release());
    await eventually(() => expect(texts(api)).toEqual(["Ship it now."]));
  });

  it("typing goes on in front of the live words", async () => {
    const { api, user } = await ready(PARAKEET_ON());
    await startRecording();
    await hears(api, "", "spoken");
    await setComposerValue(user, composer(), "typed");
    expect(composerValue(composer())).toBe("typed");
    expect(liveText(composer())).toBe("spoken");
  });

  it("Esc drops the words", async () => {
    const { api, user, mic } = await ready(PARAKEET_ON());
    await setComposerValue(user, composer(), "typed");
    await startRecording();
    await hears(api, "", "never mind");
    const id = api.live!.id;
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await eventually(() => expect(strip()).toBeNull());
    expect(mic.ended).toEqual(["cancelled"]);
    expect(api.live).toBeNull();
    // A late word of that recording shows nowhere, also not in the next one.
    await act(async () => api.hears("late", "", id));
    expect(liveText(composer())).toBe("");
    await startRecording();
    await act(async () => api.hears("late", "", id));
    expect(liveText(composer())).toBe("");
    expect(composerValue(composer())).toBe("typed");
  });

  for (const [what, leave] of [
    ["another chat", (r: Awaited<ReturnType<typeof ready>>) => r.hud.getState().setChat(2)],
    ["closing the window", (r: Awaited<ReturnType<typeof ready>>) => r.api.closeWindow()],
  ] as const)
    it(`${what} stops the microphone and drops the words`, async () => {
      const r = await ready(PARAKEET_ON());
      await startRecording();
      await hears(r.api, "", "secret");
      await act(async () => leave(r));
      await eventually(() => expect(r.mic.ended).toEqual(["cancelled"]));
      await settle();
      expect(r.api.live).toBeNull();
      expect(document.querySelector("[data-live-text]")).toBeNull();
      expect([...r.api.disk.values()].join()).not.toContain("secret");
      expect(sends(r.api)).toEqual([]);
      expect(called(r.api, "endLive")).toEqual([]);
    });

  it("the helper dies: the recording goes on and is transcribed as a whole", async () => {
    const { api } = await ready(PARAKEET_ON());
    api.transcript = "all of it";
    await startRecording();
    await hears(api, "", "all of");
    await act(async () => api.liveCrash());
    expect(strip()?.dataset.voice).toBe("recording");
    expect(liveText(composer())).toBe("all of");
    advance(2_000);
    press("Stop and edit");
    await eventually(() => expect(composerValue(composer())).toBe("all of it"));
    expect(transcribes(api)).toHaveLength(1);
  });

  it("no final text at all: what was on screen is kept, never sent", async () => {
    const { api } = await ready(PARAKEET_ON());
    api.failing.set("transcribe", { status: 500, error: "Transcription failed: engine down" });
    await startRecording();
    await hears(api, "Half a", "thought");
    await act(async () => api.liveCrash());
    advance(2_000);
    press("Send");
    await eventually(() => expect(screen.getByRole("alert").textContent).toContain("engine down"));
    expect(composerValue(composer())).toBe("Half a thought");
    await settle();
    expect(sends(api)).toEqual([]);
  });

  it("without raw audio from the microphone the recording is transcribed at the end", async () => {
    const { api, mic } = await ready(PARAKEET_ON());
    mic.noPcm = true;
    api.transcript = "at the end";
    await startRecording();
    advance(2_000);
    press("Stop and edit");
    await eventually(() => expect(composerValue(composer())).toBe("at the end"));
    expect(called(api, "endLive")).toEqual([]);
  });

  it("Alt+Space again is Stop, and the held key writes no spaces", async () => {
    const { api } = await ready(PARAKEET_ON());
    api.transcript = "pressed twice";
    await startRecording();
    advance(2_000);
    fireEvent.keyDown(composer(), { code: "Space", key: " ", altKey: true });
    await eventually(() => expect(composerValue(composer())).toBe("pressed twice"));
    fireEvent.keyDown(composer(), { code: "Space", key: " ", altKey: true });
    await eventually(() => expect(strip()?.dataset.voice).toBe("recording"));
    expect(fireEvent.keyDown(composer(), { code: "Space", key: " ", altKey: true, repeat: true })).toBe(false);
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
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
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
