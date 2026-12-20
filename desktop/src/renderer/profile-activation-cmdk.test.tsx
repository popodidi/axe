// @vitest-environment jsdom
/**
 * Profile activation and ⌘K (app.tsx): the first activation keeps a ⌘K
 * opened while profiles load; a switch between profiles closes it.
 */
import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ProfilesState } from "../shared/profiles";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";

describe("profile activation and ⌘K", () => {
  it("keeps ⌘K open across the first activation and closes it on a profile switch", async () => {
    const api = new MockApi();
    let loaded: (s: ProfilesState) => void = () => {};
    const profiles = await api.getProfiles();
    api.getProfiles = () => new Promise((r) => (loaded = r));
    const { hud } = mountApp(api);
    await settle();

    // Profiles still loading: open ⌘K, then the first profile activates.
    act(() => hud.getState().setCmdk(true));
    await act(async () => loaded(profiles));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await settle();
    expect(hud.getState().cmdk).toBe(true);
    await eventually(() => expect(screen.getByTestId("cmdk-panel")).toBeTruthy());

    // Switching to another profile drops the old profile's ⌘K.
    const other = { ...structuredClone(profiles.profiles[0]), id: "other-mac", name: "Other" };
    act(() =>
      api.setProfiles({
        profiles: [...profiles.profiles, other],
        activation: { ...profiles.activation, activeId: other.id },
      }),
    );
    await settle();
    expect(hud.getState().cmdk).toBe(false);
  });
});
