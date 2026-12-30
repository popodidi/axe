import { describe, expect, it } from "vitest";
import {
  downloading,
  inUse,
  needsInstall,
  percent,
  pickBody,
  removable,
  sizeText,
  sttFrom,
  sttOf,
  type SttModel,
  type SttView,
} from "./stt";

const model = (m: Partial<SttModel> & { id: string }): SttModel => ({ label: m.id, blurb: "", sizeBytes: 0, status: "not_installed", ...m });
const view = (over: Partial<SttView> = {}): SttView => ({
  configured: null,
  active: "sensevoice-small",
  default: "sensevoice-small",
  reported: true,
  models: [
    model({ id: "sensevoice-small", label: "SenseVoice-Small", status: "installed", sizeBytes: 180_000_000 }),
    model({ id: "whisper-small", label: "Whisper Small", status: "downloading", downloaded: 50_000_000, total: 200_000_000 }),
    model({ id: "whisper-large-v3-turbo", label: "Whisper Large-v3-Turbo", sizeBytes: 585_000_000 }),
  ],
  ...over,
});

describe("stt", () => {
  it("reads a node's stt, or none from an older server", () => {
    expect(sttOf({})).toBeNull();
    expect(sttOf({ stt: { configured: null } })).toBeNull();
    const s = sttOf({ stt: { active: "whisper-small", configured: "whisper-small", default: "sensevoice-small", models: [{ id: "x", status: "installed", accelerator: "metal" }, null, {}] } });
    expect(s).toEqual({ configured: "whisper-small", active: "whisper-small", default: "sensevoice-small", models: [model({ id: "x", status: "installed", accelerator: "metal" })] });
    expect(sttOf({ stt: { active: "x", reported: true } })?.reported).toBe(true);
    const down = { id: "x", status: "downloading", total_bytes: 0 };
    expect(percent(sttOf({ stt: { active: "x", models: [down] } })!.models[0])).toBeNull();
  });

  it("reads a computer's own list: voice input's default and each model's languages", () => {
    const own = { active: "sensevoice-small", default: "sensevoice-small", voice_default: "parakeet", models: [{ id: "parakeet", languages: ["en", 1] }] };
    expect(sttFrom(own)).toEqual({ configured: null, active: "sensevoice-small", default: "parakeet", models: [model({ id: "parakeet", languages: ["en"] })] });
  });

  it("says the model in use, marking the default", () => {
    expect(inUse(view())).toBe("SenseVoice-Small (default)");
    expect(inUse(view({ configured: "whisper-small", active: "whisper-small" }))).toBe("Whisper Small");
    expect(inUse(view({ models: [] }))).toBe("sensevoice-small (default)");
  });

  it("sizes and progress", () => {
    expect(sizeText(0)).toBe("0 MB");
    expect(sizeText(574_041_195)).toBe("574 MB");
    const s = view();
    expect(percent(s.models[1])).toBe(25);
    expect(percent(s.models[0])).toBeNull();
    expect(downloading(s)).toBe(true);
    expect(downloading(view({ models: [] }))).toBe(false);
    expect(downloading(null)).toBe(false);
  });

  it("picks: the default clears the setting and downloads when missing", () => {
    const s = view({ configured: "whisper-small", active: "whisper-small" });
    expect(pickBody(s, "sensevoice-small")).toEqual({ model: null });
    expect(pickBody(s, "whisper-large-v3-turbo")).toEqual({ model: "whisper-large-v3-turbo" });
    expect(needsInstall(s, "sensevoice-small")).toBe(false);
    const fresh = view({ models: [model({ id: "sensevoice-small" })] });
    expect(needsInstall(fresh, "sensevoice-small")).toBe(true);
    expect(needsInstall(fresh, "whisper-small")).toBe(false);
  });

  it("removes only installed models not in use", () => {
    const s = view({ configured: "whisper-small", active: "whisper-small" });
    expect(removable(s, s.models[0])).toBe(true);
    expect(removable(s, { ...s.models[1], status: "installed" })).toBe(false);
    expect(removable(s, s.models[2])).toBe(false);
  });
});
