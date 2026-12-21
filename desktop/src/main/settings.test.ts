/**
 * settings.json: app-level settings apart from profiles, seeded once from
 * the `app` object earlier builds kept in profiles.json, and
 * AXE_DESKTOP_CHANNEL read for a development run; a stored update channel
 * is ignored (the app is the channel).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ProfileStore } from "./profile/profile-store";
import { memoryBox } from "./profile/secrets";
import { DEFAULT_NOTIFICATIONS as N, DEFAULT_RC as R } from "../shared/profiles";
import { AppSettingsStore } from "./settings";

const dir = mkdtempSync(join(tmpdir(), "axe-settings-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("AppSettingsStore", () => {
  it("defaults, saves and reloads", () => {
    const file = join(dir, "a", "settings.json");
    const s = new AppSettingsStore(file);
    expect(s.app).toEqual({ theme: "system", notifications: N, sttModel: null, rc: R });
    expect(existsSync(file)).toBe(false);
    expect(s.set({ theme: "dark" })).toEqual({ theme: "dark", notifications: N, sttModel: null, rc: R });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "dark", notifications: N, sttModel: null, rc: R });
    expect(new AppSettingsStore(file).app.theme).toBe("dark");
  });

  it("seeds from profiles.json's app once, and leaves profiles.json as it was", () => {
    const profiles = join(dir, "b", "profiles.json");
    const before = { version: 1, active: null, profiles: [], secrets: {}, app: { theme: "light", updateChannel: "edge" } };
    mkdirSync(join(dir, "b"));
    writeFileSync(profiles, JSON.stringify(before), { mode: 0o600 });
    const store = new ProfileStore({ file: profiles, root: join(dir, "b", "profiles"), box: memoryBox() });
    const file = join(dir, "b", "settings.json");
    const s = new AppSettingsStore(file, { legacy: () => store.legacyApp });
    expect(s.app).toEqual({ theme: "light", notifications: N, sttModel: null, rc: R });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "light", notifications: N, sttModel: null, rc: R, updateChannel: "edge" });
    s.set({ theme: "dark" });
    // settings.json wins from now on.
    expect(new AppSettingsStore(file, { legacy: () => store.legacyApp }).app.theme).toBe("dark");
    // A profile write keeps the old object untouched.
    store.create({ name: "x", server: { mode: "remote", url: "https://a.example" }, node: { enabled: false } });
    expect(JSON.parse(readFileSync(profiles, "utf8")).app).toEqual(before.app);
  });

  it("AXE_DESKTOP_CHANNEL names a channel or nothing; a stored channel is not an app setting", () => {
    const file = join(dir, "c", "settings.json");
    expect(new AppSettingsStore(file, { env: { AXE_DESKTOP_CHANNEL: "edge" } }).envChannel).toBe("edge");
    expect(new AppSettingsStore(file, { env: { AXE_DESKTOP_CHANNEL: "nightly" } }).envChannel).toBeNull();
    mkdirSync(join(dir, "c"));
    writeFileSync(file, JSON.stringify({ theme: "dark", updateChannel: "edge" }));
    expect(new AppSettingsStore(file).app).toEqual({ theme: "dark", notifications: N, sttModel: null, rc: R });
  });

  it("a stored channel is kept as the user's choice, on every write (Axe Edge's import reads it)", () => {
    const file = join(dir, "kept", "settings.json");
    mkdirSync(join(dir, "kept"));
    writeFileSync(file, JSON.stringify({ theme: "dark", updateChannel: "edge" }));
    const s = new AppSettingsStore(file);
    expect(s.chosenChannel).toBe("edge");
    s.set({ theme: "light" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ theme: "light", updateChannel: "edge" });
    expect(new AppSettingsStore(file).chosenChannel).toBe("edge");
    // None stored, none written; a bad one is no choice.
    const plain = join(dir, "kept", "plain.json");
    new AppSettingsStore(plain).set({ theme: "dark" });
    expect(JSON.parse(readFileSync(plain, "utf8"))).not.toHaveProperty("updateChannel");
    writeFileSync(plain, JSON.stringify({ updateChannel: "nightly" }));
    expect(new AppSettingsStore(plain).chosenChannel).toBeNull();
  });

  it("an unreadable file is kept aside; bad values fall back to defaults", () => {
    const sub = join(dir, "d");
    const file = join(sub, "settings.json");
    new AppSettingsStore(file).set({ theme: "dark" });
    writeFileSync(file, "{nope");
    expect(new AppSettingsStore(file).app).toEqual({ theme: "system", notifications: N, sttModel: null, rc: R });
    expect(readdirSync(sub).some((f) => f.startsWith("settings.json.unreadable-"))).toBe(true);
    writeFileSync(file, JSON.stringify({ theme: "neon", updateChannel: "stable", sttModel: "../evil" }));
    expect(new AppSettingsStore(file).app).toEqual({ theme: "system", notifications: N, sttModel: null, rc: R });
  });

  it("notification prefs merge on a change; bad ones fall back one by one", () => {
    const file = join(dir, "e", "settings.json");
    const s = new AppSettingsStore(file);
    expect(s.set({ notifications: { sound: "subtle", mutedUntil: 1_800_000_000_000 } }).notifications).toEqual({ ...N, sound: "subtle", mutedUntil: 1_800_000_000_000 });
    expect(s.set({ theme: "dark" }).notifications.sound).toBe("subtle");
    writeFileSync(file, JSON.stringify({ notifications: { sound: "loud", preview: false, mutedUntil: -1, badge: "yes" } }));
    expect(new AppSettingsStore(file).app.notifications).toEqual({ ...N, preview: false });
  });
});
