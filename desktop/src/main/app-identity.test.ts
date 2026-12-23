import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EDGE, STABLE, appIdentity, resolveUserDataPath, runRootsDir, stableAxeCandidates } from "./app-identity";

const appData = "/Users/me/Library/Application Support";

describe("app-identity", () => {
  it("is Axe unless the build or AXE_DESKTOP_EDGE says edge", () => {
    expect(appIdentity({})).toBe(STABLE);
    expect(appIdentity({ build: "stable" })).toBe(STABLE);
    expect(appIdentity({ build: "edge" })).toBe(EDGE);
    expect(appIdentity({ env: "1" })).toBe(EDGE);
    expect(appIdentity({ env: "0", build: "edge" })).toBe(STABLE);
    expect(appIdentity({ env: " ", build: "edge" })).toBe(EDGE);
    expect(appIdentity({ env: "/Applications/Axe.app" })).toBe(STABLE);
  });

  it("Axe and Axe Edge share nothing on this Mac", () => {
    for (const k of ["name", "bundleId", "userDataDir", "keychainName", "scheme", "labelPrefix", "listen", "channel", "asset"] as const) expect(STABLE[k], k).not.toBe(EDGE[k]);
    expect(EDGE).toMatchObject({ name: "Axe Edge", scheme: "axe-desktop-edge", listen: "127.0.0.1:8791", labelPrefix: "io.axe-os.edge", channel: "edge" });
  });

  // An `Axe Desktop.app` updated to `Axe.app` keeps its profiles, settings
  // and Keychain item (no re-pairing).
  it("Axe keeps the Axe Desktop userData folder and Keychain item across the rename", () => {
    // The Keychain item is named after package.json's name, as before.
    expect(JSON.parse(readFileSync(join(import.meta.dirname, "../../package.json"), "utf8")).name).toBe(STABLE.keychainName);
    expect(STABLE).toMatchObject({ name: "Axe", bundleId: "io.axe-os.desktop", keychainName: "axe-desktop", scheme: "axe-desktop", labelPrefix: "io.axe-os", listen: "127.0.0.1:8790" });
    expect(resolveUserDataPath({ isPackaged: true, appDataDir: appData, id: STABLE })).toBe(join(appData, "Axe Desktop"));
    expect(resolveUserDataPath({ isPackaged: true, appDataDir: appData, id: EDGE })).toBe(join(appData, "Axe Edge"));
  });

  it("honors AXE_DESKTOP_USER_DATA over the packaged default", () => {
    expect(resolveUserDataPath({ envUserData: "/tmp/custom-userdata", isPackaged: true, appDataDir: appData, id: EDGE })).toBe("/tmp/custom-userdata");
  });

  it("leaves unpackaged development runs on Electron's default userData path", () => {
    expect(resolveUserDataPath({ isPackaged: false, appDataDir: appData, id: STABLE })).toBeNull();
  });

  it("keeps run folders in ~/.axe/runs, apart for each app and data folder, without spaces", () => {
    const of = (id: typeof EDGE, userData: string) => runRootsDir({ home: "/Users/me", userData, appDataDir: appData, id });
    expect(of(STABLE, join(appData, "Axe Desktop"))).toBe("/Users/me/.axe/runs/stable");
    expect(of(EDGE, join(appData, "Axe Edge"))).toBe("/Users/me/.axe/runs/edge");
    // A test copy or a development run may use the same profile ids.
    const roots = [of(EDGE, join(appData, "Axe Edge")), of(STABLE, join(appData, "Axe Desktop")), of(EDGE, "/tmp/my copy"), of(STABLE, "/tmp/my copy"), of(EDGE, "/tmp/other")];
    expect(new Set(roots).size).toBe(roots.length);
    for (const r of roots) expect(r).toMatch(/^\/Users\/me\/\.axe\/runs\/[a-z0-9-]+$/);
    expect(of(EDGE, "/tmp/my copy")).toBe(of(EDGE, "/tmp/my copy/"));
  });

  it("looks for an installed Axe as Axe.app before an older Axe Desktop.app", () => {
    expect(stableAxeCandidates("/Users/me")).toEqual([
      "/Applications/Axe.app/Contents/Resources/bin/axe",
      "/Users/me/Applications/Axe.app/Contents/Resources/bin/axe",
      "/Applications/Axe Desktop.app/Contents/Resources/bin/axe",
      "/Users/me/Applications/Axe Desktop.app/Contents/Resources/bin/axe",
    ]);
  });
});
