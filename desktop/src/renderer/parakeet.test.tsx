// @vitest-environment jsdom
/**
 * Parakeet as voice input's default, in the real renderer on a MockApi: the
 * default per platform, a pick the user made stays, a user of another model is
 * offered it once, and the language switches between it and SenseVoice so that
 * it never hears another language than English.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp, setComposerValue, settle } from "../test/render";
import { openSettings } from "../test/settings";
import { DEFAULT_STT_MODEL, localStt, modelFor, PARAKEET, toOffer } from "../shared/stt";
import { PCM_MIME } from "../shared/voice";
import { reloadVoicePrefs, voicePrefs } from "./voice-prefs";

const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const calls = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args);

async function ready(setup: (api: MockApi) => void) {
  const api = new MockApi();
  setup(api);
  const app = mountApp(api);
  await eventually(() => expect(composer()).toBeTruthy());
  await settle();
  return { api, ...app };
}
const press = () => fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
const OFFER = { name: "Use Parakeet v2 for English?" };

/** Records for over a second and stops. */
async function dictate() {
  press();
  await eventually(() => expect(screen.getByRole("button", { name: "Stop and edit" }).hasAttribute("disabled")).toBe(false));
  await new Promise((r) => setTimeout(r, 1100));
  fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
  await eventually(() => expect(screen.queryByTestId("voice-strip")).toBeNull());
}
async function language(user: Awaited<ReturnType<typeof ready>>["user"], name: string) {
  await user.click(screen.getByRole("button", { name: "Voice input options" }));
  await user.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name }));
  await eventually(() => expect(screen.queryByRole("menu")).toBeNull());
}

beforeEach(() => {
  localStorage.clear();
  reloadVoicePrefs();
});

describe("which model voice input uses", () => {
  const view = (parakeet: boolean, setting: string | null, ...installed: string[]) => {
    const api = new MockApi();
    api.parakeetMac(...installed);
    if (!parakeet) {
      api.sttDefault = DEFAULT_STT_MODEL;
      api.localModels = api.localModels.filter((m) => m.id !== PARAKEET);
    }
    api.profiles.app.sttModel = setting;
    return api.localStt();
  };

  it("nothing installed: Parakeet where it runs, else SenseVoice", () => {
    expect(view(true, null).voiceModel).toBe(PARAKEET);
    expect(view(false, null).voiceModel).toBe("sensevoice-small");
  });

  it("no pick: the installed model until Parakeet is there; a pick always stays", () => {
    expect(view(true, null, "sensevoice-small").voiceModel).toBe("sensevoice-small");
    expect(view(true, null, "whisper-small").voiceModel).toBe("whisper-small");
    expect(view(true, null, "sensevoice-small", PARAKEET).voiceModel).toBe(PARAKEET);
    expect(view(true, "whisper-small", "whisper-small", PARAKEET).voiceModel).toBe("whisper-small");
    expect(view(true, "sensevoice-small", PARAKEET).voiceModel).toBe("sensevoice-small");
  });

  it("another language than English never goes to Parakeet, whatever is installed", () => {
    for (const s of [view(true, null), view(true, PARAKEET, PARAKEET), view(true, null, PARAKEET, "sensevoice-small")]) {
      for (const l of ["zh", "yue", "ja", "ko"]) expect(modelFor(s, l)).toBe("sensevoice-small");
      for (const l of ["auto", "en"]) expect(modelFor(s, l)).toBe(PARAKEET);
    }
    // A model of many languages keeps them.
    expect(modelFor(view(true, "whisper-small", "whisper-small"), "ja")).toBe("whisper-small");
  });

  it("lists the default first", () => {
    expect(view(true, null).models[0].id).toBe(PARAKEET);
    expect(view(false, null).models[0].id).toBe("sensevoice-small");
  });

  it("offers it only to a user with no pick, a working model, and English", () => {
    expect(toOffer(view(true, null, "sensevoice-small"), "auto")?.id).toBe(PARAKEET);
    expect(toOffer(view(true, null, "sensevoice-small"), "zh")).toBeNull();
    expect(toOffer(view(true, "sensevoice-small", "sensevoice-small"), "auto")).toBeNull();
    expect(toOffer(view(true, null, "sensevoice-small", PARAKEET), "auto")).toBeNull();
    expect(toOffer(view(true, null), "auto")).toBeNull();
    expect(toOffer(view(false, null, "sensevoice-small"), "auto")).toBeNull();
    expect(localStt(view(true, null), "gone").voiceModel).toBe(PARAKEET);
  });
});

describe("the offer", () => {
  it("declined: remembered, also after a restart, and voice input goes on as before", async () => {
    const { api, user, mic, unmount } = await ready((a) => a.parakeetMac("sensevoice-small"));
    press();
    const offer = await screen.findByRole("dialog", OFFER);
    expect(offer.textContent).toContain("English only");
    expect(mic.starts).toEqual([]);
    await user.click(within(offer).getByRole("button", { name: "Not now" }));
    await dictate();
    expect(calls(api, "installLocalStt")).toEqual([]);
    expect(calls(api, "transcribe")).toEqual([["audio/webm;codecs=opus", 7, "auto", "sensevoice-small"]]);
    unmount();
    reloadVoicePrefs();
    const again = await ready((a) => a.parakeetMac("sensevoice-small"));
    press();
    await eventually(() => expect(again.mic.starts).toHaveLength(1));
    expect(screen.queryByRole("dialog", OFFER)).toBeNull();
  });

  it("Escape declines", async () => {
    const { user } = await ready((a) => a.parakeetMac("sensevoice-small"));
    press();
    await screen.findByRole("dialog", OFFER);
    await user.keyboard("{Escape}");
    await eventually(() => expect(screen.queryByRole("dialog", OFFER)).toBeNull());
    expect(voicePrefs().offerAnswered).toBe(true);
  });

  it("accepted: the old model works until the download is done, then Parakeet does", async () => {
    const { api, user } = await ready((a) => a.parakeetMac("sensevoice-small"));
    press();
    await user.click(within(await screen.findByRole("dialog", OFFER)).getByRole("button", { name: "Download (464 MB)" }));
    expect(calls(api, "installLocalStt")).toEqual([[PARAKEET]]);
    expect(screen.getByText("Downloading Parakeet v2: voice input uses SenseVoice Small until it is ready")).toBeTruthy();
    await dictate();
    expect(calls(api, "transcribe").at(-1)![3]).toBe("sensevoice-small");
    api.sttFinish(PARAKEET);
    await settle();
    await dictate();
    expect(calls(api, "endLive")).toEqual([[3202]]);
    expect(api.profiles.app.sttModel).toBeNull();
  });
});

describe("the language", () => {
  it("automatic reads English; another language uses SenseVoice; English returns to Parakeet", async () => {
    const { api, user } = await ready((a) => a.parakeetMac("sensevoice-small", PARAKEET));
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitemradio", { name: "Detect automatically" })).toBeNull();
    expect(within(menu).getByRole("menuitemradio", { name: "English" }).getAttribute("aria-checked")).toBe("true");
    await user.click(within(menu).getByRole("menuitemradio", { name: "日本語" }));
    await dictate();
    expect(calls(api, "transcribe").at(-1)).toEqual(["audio/webm;codecs=opus", 7, "ja", "sensevoice-small"]);
    await language(user, "English");
    await dictate();
    expect(calls(api, "endLive")).toEqual([[3202]]);
    // No setting was touched on the way.
    expect(calls(api, "setAppSettings")).toEqual([]);
  });

  it("offers SenseVoice's download at once when it is missing", async () => {
    const { api, user } = await ready((a) => a.parakeetMac(PARAKEET));
    await language(user, "한국어");
    const picker = await screen.findByRole("dialog", { name: "Choose a speech model" });
    expect(picker.textContent).toContain("한국어 needs SenseVoice Small: Parakeet v2 understands English only.");
    await user.click(within(picker).getByRole("button", { name: "Download & use" }));
    expect(calls(api, "installLocalStt")).toEqual([["sensevoice-small"]]);
    expect(api.profiles.app.sttModel).toBeNull();
  });

  it("picking Parakeet while another language is set goes back to English", async () => {
    const { api, user } = await ready((a) => a.parakeetMac("sensevoice-small", PARAKEET));
    await language(user, "中文 (Mandarin)");
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: "SenseVoice Small" }).getAttribute("aria-checked")).toBe("true");
    await user.click(within(menu).getByRole("menuitemradio", { name: "Parakeet v2" }));
    await eventually(() => expect(voicePrefs().language).toBe("auto"));
    expect(api.profiles.app.sttModel).toBe(PARAKEET);
    // The next recording uses what was just picked.
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: "SenseVoice Small" }));
    await eventually(() => expect(api.profiles.app.sttModel).toBe("sensevoice-small"));
    await settle();
    await dictate();
    expect(calls(api, "transcribe").at(-1)![3]).toBe("sensevoice-small");
  });

  it("Settings says which model a language uses", async () => {
    const { user } = await ready((a) => a.parakeetMac(PARAKEET));
    const dialog = await openSettings(user, "Voice");
    await eventually(() => expect(dialog.textContent).toContain("Parakeet v2 understands English only; the other languages use SenseVoice Small"));
    await user.click(within(dialog).getByRole("combobox", { name: "Language" }));
    await user.click(await screen.findByRole("option", { name: "日本語" }));
    await eventually(() => expect(dialog.textContent).toContain("SenseVoice Small transcribes 日本語: download it above. English uses Parakeet v2 again"));
  });
});

describe("failures", () => {
  it("a helper crash shows its message and keeps the typed text", async () => {
    const { api, user } = await ready((a) => a.parakeetMac(PARAKEET));
    await setComposerValue(user, composer(), "typed before");
    const error = "Voice input stopped unexpectedly: nothing was added. Try again";
    api.failing.set("endLive", { status: 500, error });
    api.failing.set("transcribe", { status: 500, error });
    await dictate();
    // The whole recording got a second try.
    expect(calls(api, "transcribe")).toEqual([[PCM_MIME, 14, "auto", PARAKEET]]);
    expect(screen.getByRole("alert").textContent).toContain("Voice input stopped unexpectedly");
    expect(composerValue(composer())).toBe("typed before");
  });
});
