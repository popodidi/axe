import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProfileStore } from "./profile/profile-store";
import { ProfileStateStore } from "./profile-state-store";
import { AppSettingsStore } from "./settings";
import { MARK, declineImport, importDetail, importPlan, runImport } from "./edge-import";
import { memoryBox } from "./profile/secrets";

const put = (file: string, v: unknown) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(v));
};

/** Axe's folder as an edge build of the one app left it, and an empty Axe Edge folder. */
function setup(channel: "edge" | "beta" = "edge") {
  const root = mkdtempSync(join(tmpdir(), "axe-edge-import-"));
  const from = join(root, "Axe Desktop");
  const to = join(root, "Axe Edge");
  put(join(from, "profiles.json"), {
    version: 1,
    active: "hlab",
    profiles: [
      { id: "this-mac", name: "This Mac", server: { mode: "local", dir: join(from, "profiles/this-mac/server"), listen: "127.0.0.1:8790", auth: false }, node: { enabled: true, dir: join(from, "profiles/this-mac/node") }, client: {} },
      {
        id: "hlab",
        name: "hlab",
        server: { mode: "remote", url: "http://axe.example.lan", tokenRef: "key-1" },
        node: { enabled: true, dir: join(from, "profiles/hlab/node"), tokenRef: "key-2", enrollment: { name: "mac", identityRef: "key-3", epoch: 4 } },
        client: { companionSide: "left", sideWidth: 420, rcClientId: "rc-1", lastChatId: "c9" },
      },
    ],
    secrets: { "key-1": "sealed", "key-2": "sealed", "key-3": "sealed" },
  });
  put(join(from, "settings.json"), { theme: "dark", updateChannel: channel, notifications: { banners: "always", sound: false, badge: true }, sttModel: null, rc: { mode: "ask" } });
  put(join(from, "workspaces.json"), { version: 1, workspaces: { hlab: { tabs: ["a"] }, "this-mac": { tabs: ["b"] } } });
  put(join(from, "ui-state.json"), { version: 1, workspaces: { hlab: { companion: "side" } } });
  return { root, from, to };
}

describe("Axe Edge's first-launch import", () => {
  it("offers the remote profiles of an edge build of Axe, once", () => {
    const t = setup();
    const plan = importPlan(t)!;
    expect(plan.profiles.map((p) => p.id)).toEqual(["hlab"]);
    expect(plan.active).toBe("hlab");
    expect(importDetail(plan)).toContain("a profile from the edge build of Axe you used before: hlab");
    declineImport(plan);
    expect(importPlan(t)).toBeNull();
    expect(existsSync(join(t.to, "profiles.json"))).toBe(false);
  });

  it("asks nothing when Axe followed beta, Axe Edge has profiles, or nothing is remote", () => {
    expect(importPlan(setup("beta"))).toBeNull();
    const t = setup();
    put(join(t.to, "profiles.json"), { version: 1, active: null, profiles: [], secrets: {} });
    expect(importPlan(t)).toBeNull();
    const fresh = mkdtempSync(join(tmpdir(), "axe-edge-import-"));
    expect(importPlan({ from: join(fresh, "none"), to: join(fresh, "Axe Edge") })).toBeNull();
  });

  it("copies servers, names, layout and settings under the same ids, never a key, a node or a local server", () => {
    const t = setup();
    const before = readFileSync(join(t.from, "profiles.json"), "utf8");
    runImport(importPlan(t)!, Date.UTC(2026, 11, 21));
    // Axe's files are only read.
    expect(readFileSync(join(t.from, "profiles.json"), "utf8")).toBe(before);
    const store = new ProfileStore({ file: join(t.to, "profiles.json"), root: join(t.to, "profiles"), box: memoryBox(), listen: "127.0.0.1:8791" });
    expect(store.activeId).toBe("hlab");
    expect(store.list()).toEqual([{ id: "hlab", name: "hlab", server: { mode: "remote", url: "http://axe.example.lan" }, node: { enabled: false }, client: { companionSide: "left", sideWidth: 420 } }]);
    expect(store.views()[0]).toMatchObject({ id: "hlab" });
    expect(new ProfileStateStore(join(t.to, "workspaces.json")).get("hlab")).toEqual({ tabs: ["a"] });
    expect(new ProfileStateStore(join(t.to, "workspaces.json")).get("this-mac")).toBeNull();
    expect(new ProfileStateStore(join(t.to, "ui-state.json")).get("hlab")).toEqual({ companion: "side" });
    const settings = new AppSettingsStore(join(t.to, "settings.json"));
    expect(settings.stored).toMatchObject({ theme: "dark", updateChannel: "edge" });
    expect(JSON.parse(readFileSync(join(t.to, MARK), "utf8"))).toEqual({ at: "2026-12-21T00:00:00.000Z", from: t.from, imported: ["hlab"] });
    expect(importPlan(t)).toBeNull();
    // A local profile made now is Axe Edge's own, on its own port.
    expect(store.create({ server: { mode: "local" }, node: { enabled: false } }).server).toMatchObject({ mode: "local", listen: "127.0.0.1:8791" });
  });
});
