/**
 * The renderer's side of remote control (rc-ui.ts): a validated change is
 * applied with the companion's own store actions, the side and width are
 * saved with the profile as Settings and the drag save them, and a read
 * answers only the paths it was asked for.
 */
import { describe, expect, it } from "vitest";
import type { ProfilePatch } from "../shared/profiles";
import { applyRc } from "./rc-ui";
import { createHud } from "./hud-store";

function setup(init: Parameters<typeof createHud>[0] = {}) {
  const store = createHud(init);
  const saved: [string, ProfilePatch][] = [];
  const api = {
    updateProfile: async (id: string, patch: ProfilePatch) => {
      saved.push([id, patch]);
      return { ok: true as const, value: null as never };
    },
  };
  return { store, saved, api };
}

describe("applyRc", () => {
  it("reads the companion's paths", async () => {
    const { store, api } = setup({ form: "focus", side: "left", width: 400 });
    expect(await applyRc({ op: "read", paths: ["companion.form", "companion.width", "nope"] }, store, api, "p1")).toEqual({
      ok: true,
      value: { "companion.form": "focus", "companion.width": 400 },
    });
  });

  it("moves the companion as the keys do: docking remembers the floating form", async () => {
    const { store, api, saved } = setup({ form: "focus" });
    expect(await applyRc({ op: "apply", patch: { "companion.form": "side" } }, store, api, "p1")).toEqual({ ok: true, value: { "companion.form": "side" } });
    expect(store.getState()).toMatchObject({ form: "side", lastFloat: "focus" });
    // ⌘B now floats it back to Focus, as after a keyboard dock.
    store.getState().toggleDock();
    expect(store.getState().form).toBe("focus");
    await applyRc({ op: "apply", patch: { "companion.form": "card" } }, store, api, "p1");
    expect(store.getState()).toMatchObject({ form: "card", lastFloat: "card" });
    store.getState().setCmdk(true);
    await applyRc({ op: "apply", patch: { "companion.form": "pill" } }, store, api, "p1");
    expect(store.getState()).toMatchObject({ form: "pill", cmdk: false });
    expect(saved).toEqual([]);
  });

  it("saves the side and width with the active profile", async () => {
    const { store, api, saved } = setup();
    const r = await applyRc({ op: "apply", patch: { "companion.side": "left", "companion.width": 500 } }, store, api, "p1");
    expect(r).toEqual({ ok: true, value: { "companion.side": "left", "companion.width": 500 } });
    expect(store.getState()).toMatchObject({ side: "left", width: 500 });
    expect(saved).toEqual([["p1", { companionSide: "left", sideWidth: 500 }]]);
  });

  it("opens search, and refuses an action it does not know", async () => {
    const { store, api } = setup();
    expect(await applyRc({ op: "act", name: "search.open", args: {} }, store, api, "p1")).toEqual({ ok: true, value: {} });
    expect(store.getState().cmdk).toBe(true);
    expect(await applyRc({ op: "act", name: "x.y", args: {} }, store, api, "p1")).toMatchObject({ ok: false, error: { code: "rc_unknown" } });
  });
});
