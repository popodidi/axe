/** The first run's profile (first-run.ts): made and started with nothing saved, taken up again, given up for another one. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FRESH_UI_STATE } from "../../shared/fresh-ui-state";
import type { Activation } from "../../shared/profiles";
import { FirstRun } from "./first-run";
import { ProfileStore } from "./profile-store";
import type { SecretBox } from "./secrets";

const box: SecretBox = { kind: () => "keyring", encrypt: (s) => s, decrypt: (s) => s };

function setup(dir = mkdtempSync(join(tmpdir(), "axe-first-run-"))) {
  const store = new ProfileStore({ root: join(dir, "profiles"), file: join(dir, "profiles.json"), box });
  const ui = new Map<string, unknown>();
  const switched: string[] = [];
  /** What the switch ends on: the asked one, unless it was refused. */
  let refuse = false;
  const activator = {
    switchTo: async (id: string): Promise<Activation> => {
      switched.push(id);
      const on = refuse ? store.activeId : id;
      if (!refuse) store.setActive(id);
      return { activeId: on, phase: "ready", server: "running", node: "running" };
    },
  };
  const notify = vi.fn();
  const uiStates = { get: (id: string) => ui.get(id) ?? null, set: (id: string, v: unknown) => void ui.set(id, v) };
  return { dir, store, ui, switched, notify, refuse: () => (refuse = true), first: new FirstRun({ store, activator, uiStates, notify }) };
}

describe("FirstRun", () => {
  it("makes This Mac with a server and node, starts it, and opens it in full chat", () => {
    const t = setup();
    expect(t.first.start()).toBe(true);
    const [p] = t.store.list();
    expect(p).toMatchObject({ name: "This Mac", setup: true, server: { mode: "local" }, node: { enabled: true } });
    expect(t.switched).toEqual([p!.id]);
    expect(t.ui.get(p!.id)).toEqual(FRESH_UI_STATE);
    expect(t.notify).toHaveBeenCalled();
  });

  it("goes on with the unfinished one after a relaunch, and is over once finished", () => {
    const t = setup();
    t.first.start();
    const id = t.store.list()[0]!.id;
    const again = setup(t.dir);
    expect(again.first.start()).toBe(true);
    expect(again.store.list().map((p) => p.id)).toEqual([id]);
    again.first.finish(id);
    expect(again.store.list()[0]).not.toHaveProperty("setup", true);
    const later = setup(t.dir);
    expect(later.first.start()).toBe(false);
    expect(later.switched).toEqual([]);
  });

  it("never touches a profile made before it: no first run, no new layout", () => {
    const t = setup();
    const old = t.store.create({ server: { mode: "local" }, node: { enabled: true } });
    expect(t.first.start()).toBe(false);
    expect(t.store.list()).toEqual([old]);
    expect(t.ui.size).toBe(0);
  });

  it("goes with the switch to another server, and stays when that switch is refused", async () => {
    const t = setup();
    t.first.start();
    await t.first.replaceWith(t.first.create({ server: { mode: "remote", url: "https://axe.example.com" }, node: { enabled: false } }));
    expect(t.store.list().map((p) => p.server.mode)).toEqual(["remote"]);
    const u = setup();
    u.first.start();
    await Promise.resolve();
    u.refuse();
    await u.first.replaceWith(u.first.create({ server: { mode: "remote", url: "https://axe.example.com" }, node: { enabled: false } }));
    expect(u.store.list()).toHaveLength(2);
  });
});
