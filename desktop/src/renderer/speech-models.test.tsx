// @vitest-environment jsdom
/**
 * Speech-to-text model choice in the real renderer on a MockApi (store doc
 * harvis/docs/decisions/axe-stt-model-choice.md §3.1): Settings → Voice
 * lists only this Mac's models, downloads one on pick with progress and
 * Cancel, picks the one in use among installed ones and removes others;
 * Settings → Speech-to-Text sets a node's model on the server from only
 * the models that node reported; the voice menu switches among installed
 * models and "Manage models…" opens Settings → Voice; the first voice use
 * with the model missing opens the picker instead of downloading silently;
 * and cancelling a transcription kills it in Main.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { MockApi, sttModels } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";
import { openNode, openSettings } from "../test/settings";
import { MODEL_READY } from "./components/composer";
import { reloadVoicePrefs } from "./voice-prefs";

const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const calls = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args);

async function ready(api = new MockApi()) {
  const app = mountApp(api);
  await eventually(() => expect(composer()).toBeTruthy());
  await settle();
  return { api, ...app };
}

beforeEach(() => {
  localStorage.clear();
  reloadVoicePrefs();
});

describe("Settings → Voice (this Mac)", () => {
  it("lists this Mac's models; downloads on pick with progress and Cancel; picks and removes", async () => {
    const { api, user } = await ready();
    const dialog = await openSettings(user, "Voice");
    const list = await within(dialog).findByRole("radiogroup", { name: "Speech model on this Mac" });
    const rows = () => within(list).getAllByRole("listitem");
    expect(rows().map((r) => r.querySelector("input")!.value)).toEqual(["sensevoice-small", "whisper-small", "whisper-large-v3-turbo"]);
    expect(rows()[0].textContent).toContain("in use");
    expect(rows()[1].textContent).toContain("192 MB");
    // Not installed: not pickable until downloaded.
    expect(within(rows()[1]).getByRole("radio").hasAttribute("disabled")).toBe(true);

    await user.click(within(list).getByRole("button", { name: "Download Whisper Small" }));
    expect(calls(api, "installLocalStt")).toEqual([["whisper-small"]]);
    await eventually(() => expect(within(list).getByRole("progressbar", { name: "Downloading Whisper Small" })).toBeTruthy());
    api.sttProgress("whisper-small", 96_000_000);
    await eventually(() => expect(within(list).getByRole("progressbar").getAttribute("value")).toBe("50"));
    expect(rows()[1].textContent).toContain("50%");
    await user.click(within(list).getByRole("button", { name: "Cancel downloading Whisper Small" }));
    expect(calls(api, "cancelLocalStt")).toEqual([["whisper-small"]]);
    await eventually(() => expect(within(list).getByRole("button", { name: "Download Whisper Small" })).toBeTruthy());

    // Downloaded: picked as voice input's model; the other one can go.
    await user.click(within(list).getByRole("button", { name: "Download Whisper Small" }));
    api.sttFinish("whisper-small");
    await eventually(() => expect(within(rows()[1]).getByRole("radio").hasAttribute("disabled")).toBe(false));
    await user.click(within(rows()[1]).getByRole("radio"));
    await eventually(() => expect(api.profiles.app.sttModel).toBe("whisper-small"));
    await eventually(() => expect(rows()[1].textContent).toContain("in use"));
    await user.click(within(list).getByRole("button", { name: "Remove SenseVoice Small" }));
    expect(calls(api, "removeLocalStt")).toEqual([["sensevoice-small"]]);
    // Back to automatic.
    await user.click(within(dialog).getByRole("button", { name: "Use automatic" }));
    await eventually(() => expect(api.profiles.app.sttModel).toBeNull());
    // The microphone and language are here too.
    expect(within(dialog).getByRole("combobox", { name: "Language" })).toBeTruthy();
  });

  it("a failed download says why and offers Retry", async () => {
    const { api, user } = await ready();
    const dialog = await openSettings(user, "Voice");
    const list = await within(dialog).findByRole("radiogroup", { name: "Speech model on this Mac" });
    await user.click(within(list).getByRole("button", { name: "Download Whisper Large v3 Turbo" }));
    api.sttFinish("whisper-large-v3-turbo", "the download stopped: connection reset");
    await eventually(() => expect(list.textContent).toContain("connection reset"));
    expect(within(list).getByRole("button", { name: "Retry Whisper Large v3 Turbo" })).toBeTruthy();
  });

  it("credits Parakeet where it runs, and only there", async () => {
    const api = new MockApi();
    api.parakeetMac("sensevoice-small");
    const { user } = await ready(api);
    const dialog = await openSettings(user, "Voice");
    await eventually(() => expect(dialog.textContent).toContain("by NVIDIA, converted to Core ML by Fluid Inference, under CC BY 4.0"));
    await user.click(within(dialog).getByRole("link", { name: "CC BY 4.0" }));
    expect(calls(api, "openExternal")).toEqual([["https://creativecommons.org/licenses/by/4.0/"]]);
  });

  it("no credit without it", async () => {
    const { user } = await ready();
    const dialog = await openSettings(user, "Voice");
    await within(dialog).findByRole("radiogroup", { name: "Speech model on this Mac" });
    expect(dialog.textContent).not.toContain("NVIDIA");
  });
});

describe("Settings → Nodes → Speech-to-text", () => {
  it("does not call a model in use that is not downloaded yet", async () => {
    const api = new MockApi();
    api.nodes = [{ name: "mac", state: "active", connected: true }];
    const { user } = await ready(api);
    const dialog = await openSettings(user);
    api.nodeStt.set("mac", { configured: "whisper-small", active: "whisper-small", default: "sensevoice-small", models: sttModels() });
    await openNode(user, dialog, "mac");
    await user.click(await waitFor(() => dialog.querySelector<HTMLElement>("[data-part=speech]")!));
    const list = await within(dialog).findByRole("radiogroup", { name: "Speech model on mac" });
    expect(list.textContent).not.toContain("in use");
    expect(within(list).getAllByRole("listitem")[1]!.textContent).toContain("chosen, not downloaded yet");
  });

  it("shows only the node's reported models and sets one on the server", async () => {
    const api = new MockApi();
    api.nodes = [
      { name: "mac", state: "active", connected: true },
      { name: "gpu-1", state: "active", connected: true },
    ];
    api.nodeStt.set("gpu-1", { configured: null, active: "sensevoice-small", default: "sensevoice-small", models: sttModels("sensevoice-small").slice(0, 2) });
    const { user } = await ready(api);
    const dialog = await openSettings(user);
    const speech = async (node: string) => {
      await openNode(user, dialog, node);
      await user.click(await waitFor(() => dialog.querySelector<HTMLElement>("[data-part=speech]")!));
      return within(dialog).findByRole("radiogroup", { name: `Speech model on ${node}` });
    };
    const list = await speech("mac");
    expect(within(list).getAllByRole("radio").length).toBe(3);
    // Another node: only what it reported.
    await user.click(within(dialog).getByRole("button", { name: "mac" }));
    await user.click(within(dialog).getByRole("button", { name: "Nodes", current: false }));
    const gpu = await speech("gpu-1");
    expect(within(gpu).getAllByRole("radio").map((r) => (r as HTMLInputElement).value)).toEqual(["sensevoice-small", "whisper-small"]);
    expect(within(gpu).getAllByRole("listitem")[0]!.textContent).toContain("in use");
    // Picking one it lacks sets it and the node downloads it.
    await user.click(within(gpu).getAllByRole("radio")[1]);
    expect(calls(api, "setNodeStt")).toEqual([["gpu-1", "whisper-small"]]);
    await eventually(() => expect(within(gpu).getByRole("progressbar", { name: "Downloading Whisper Small" })).toBeTruthy());
    await user.click(within(gpu).getByRole("button", { name: "Cancel downloading Whisper Small" }));
    expect(calls(api, "cancelNodeStt")).toEqual([["gpu-1", "whisper-small"]]);
    // The default one follows the default again.
    await user.click(within(gpu).getAllByRole("radio")[0]);
    expect(calls(api, "setNodeStt").at(-1)).toEqual(["gpu-1", null]);
  });
});

describe("the voice menu and the first use", () => {
  it("switches among installed models and opens Settings → Voice from Manage models…", async () => {
    const api = new MockApi();
    api.localModels = sttModels("sensevoice-small", "whisper-small");
    const { user } = await ready(api);
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: "SenseVoice Small" }).getAttribute("aria-checked")).toBe("true");
    expect(within(menu).queryByRole("menuitemradio", { name: "Whisper Large v3 Turbo" })).toBeNull();
    await user.click(within(menu).getByRole("menuitemradio", { name: "Whisper Small" }));
    await eventually(() => expect(api.profiles.app.sttModel).toBe("whisper-small"));
    await user.click(screen.getByRole("button", { name: "Voice input options" }));
    await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Manage models…" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByTestId("settings-scope").textContent).toBe("Axe · This Mac");
    expect(within(dialog).getByRole("heading", { name: "Voice" })).toBeTruthy();
  });

  it("with no model on this Mac, the microphone opens the picker; Download & use shows progress and ends ready", async () => {
    const api = new MockApi();
    api.localModels = sttModels();
    const { mic, user } = await ready(api);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    const picker = await screen.findByRole("dialog", { name: "Choose a speech model" });
    // Nothing recorded, nothing downloaded yet.
    expect(mic.starts).toEqual([]);
    expect(calls(api, "installLocalStt")).toEqual([]);
    await user.click(within(picker).getByRole("radio", { name: /Whisper Small/ }));
    await user.click(within(picker).getByRole("button", { name: "Download & use" }));
    expect(api.profiles.app.sttModel).toBe("whisper-small");
    expect(calls(api, "installLocalStt")).toEqual([["whisper-small"]]);
    api.sttProgress("whisper-small", 50_000_000);
    await eventually(() => expect(within(picker).getByRole("progressbar")).toBeTruthy());
    api.sttFinish("whisper-small");
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Choose a speech model" })).toBeNull());
    expect(screen.getByText(MODEL_READY)).toBeTruthy();
    // Now the microphone records.
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await eventually(() => expect(mic.starts.length).toBe(1));
  });

  it("Cancel in the picker stops the download", async () => {
    const api = new MockApi();
    api.localModels = sttModels();
    const { user } = await ready(api);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    const picker = await screen.findByRole("dialog", { name: "Choose a speech model" });
    await user.click(within(picker).getByRole("button", { name: "Download & use" }));
    expect(calls(api, "installLocalStt")).toEqual([["sensevoice-small"]]);
    // The default keeps the setting automatic.
    expect(api.profiles.app.sttModel).toBeNull();
    await eventually(() => expect(within(picker).getByRole("progressbar")).toBeTruthy());
    await user.click(within(picker).getByRole("button", { name: "Cancel" }));
    expect(calls(api, "cancelLocalStt")).toEqual([["sensevoice-small"]]);
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Choose a speech model" })).toBeNull());
  });

  it("cancelling a transcription in progress kills it in Main", async () => {
    const api = new MockApi();
    api.holding.add("transcribe");
    const { user } = await ready(api);
    fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
    await eventually(() => expect(screen.getByRole("button", { name: "Stop and edit" }).hasAttribute("disabled")).toBe(false));
    await new Promise((r) => setTimeout(r, 1100));
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
    await eventually(() => expect(screen.getByTestId("voice-strip").dataset.voice).toBe("transcribing"));
    await user.click(screen.getByRole("button", { name: "Cancel transcription" }));
    expect(calls(api, "cancelTranscribe")).toEqual([[]]);
    expect(screen.queryByTestId("voice-strip")).toBeNull();
  });
});
