/**
 * settings.json: app-level settings apart from profiles, seeded once from
 * the `app` object earlier builds kept in profiles.json, and the update
 * channel overridden by AXE_DESKTOP_CHANNEL.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ProfileStore } from "./profile/profile-store";
import { memoryBox } from "./profile/secrets";
import { AppSettingsStore } from "./settings";

const dir = mkdtempSync(join(tmpdir(), "axe-settings-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("AppSettingsStore", () => {
  it("defaults, saves and reloads", () => {
    const file = join(dir, "a", "settings.json");
    const s = new AppSettingsStore(file);
    expect(s.app).toEqual({ theme: "system", updateChannel: "beta" });
    expect(existsSync(file)).toBe(false);
    expect(s.set({ updateChannel: "edge" })).toEqual({ theme: "system", updateChannel: "edge" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "system", updateChannel: "edge" });
    expect(new AppSettingsStore(file).channel()).toEqual({ channel: "edge", from: "settings" });
  });

  it("seeds from profiles.json's app once, and leaves profiles.json as it was", () => {
    const profiles = join(dir, "b", "profiles.json");
    const before = { version: 1, active: null, profiles: [], secrets: {}, app: { theme: "light", updateChannel: "edge" } };
    mkdirSync(join(dir, "b"));
    writeFileSync(profiles, JSON.stringify(before), { mode: 0o600 });
    const store = new ProfileStore({ file: profiles, root: join(dir, "b", "profiles"), box: memoryBox() });
    const file = join(dir, "b", "settings.json");
    const s = new AppSettingsStore(file, { legacy: () => store.legacyApp });
    expect(s.app).toEqual({ theme: "light", updateChannel: "edge" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ theme: "light", updateChannel: "edge" });
    s.set({ updateChannel: "beta" });
    // settings.json wins from now on.
    expect(new AppSettingsStore(file, { legacy: () => store.legacyApp }).app.updateChannel).toBe("beta");
    // A profile write keeps the old object untouched.
    store.create({ name: "x", server: { mode: "remote", url: "https://a.example" }, node: { enabled: false } });
    expect(JSON.parse(readFileSync(profiles, "utf8")).app).toEqual(before.app);
  });

  it("AXE_DESKTOP_CHANNEL overrides the channel, not the stored setting; junk is ignored", () => {
    const file = join(dir, "c", "settings.json");
    const s = new AppSettingsStore(file, { env: { AXE_DESKTOP_CHANNEL: "edge" } });
    expect(s.channel()).toEqual({ channel: "edge", from: "env" });
    s.set({ updateChannel: "beta" });
    expect(s.app.updateChannel).toBe("edge");
    expect(s.stored.updateChannel).toBe("beta");
    expect(new AppSettingsStore(file, { env: { AXE_DESKTOP_CHANNEL: "nightly" } }).channel()).toEqual({ channel: "beta", from: "settings" });
  });

  it("an unreadable file is kept aside; bad values fall back to defaults", () => {
    const sub = join(dir, "d");
    const file = join(sub, "settings.json");
    new AppSettingsStore(file).set({ theme: "dark" });
    writeFileSync(file, "{nope");
    expect(new AppSettingsStore(file).app).toEqual({ theme: "system", updateChannel: "beta" });
    expect(readdirSync(sub).some((f) => f.startsWith("settings.json.unreadable-"))).toBe(true);
    writeFileSync(file, JSON.stringify({ theme: "neon", updateChannel: "stable" }));
    expect(new AppSettingsStore(file).app).toEqual({ theme: "system", updateChannel: "beta" });
  });
});
