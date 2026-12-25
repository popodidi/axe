// @vitest-environment jsdom
/** Settings → General → App icon: the pictures of this app's own two icons, on a Mac only. */
import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { openSettings } from "../test/settings";

const on = (platform: string) => vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
afterEach(() => vi.restoreAllMocks());

async function open(edge = false) {
  const api = new MockApi();
  api.setProfiles({ edge });
  const { user, unmount } = mountApp(api);
  await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
  return { api, user, unmount, dialog: await openSettings(user, "General") };
}

describe("App icon", () => {
  it("offers Light, Dark and Auto with this app's icons, and applies a choice at once", async () => {
    on("MacIntel");
    for (const [edge, name] of [[false, "axe"], [true, "edge"]] as const) {
      const { api, user, unmount, dialog } = await open(edge);
      const group = within(dialog).getByRole("radiogroup", { name: "App icon" });
      expect(within(group).getAllByRole("radio").map((r) => (r as HTMLInputElement).value)).toEqual(["light", "dark", "auto"]);
      const pictures = [...group.querySelectorAll("img")].map((i) => /(axe|edge)-(light|dark)-preview/.exec(i.src)?.[0]);
      expect(pictures).toEqual(["light", "dark", "dark", "light"].map((t) => `${name}-${t}-preview`));
      for (const [label, value] of [["Dark", "dark"], ["Auto", "auto"], ["Light", "light"]] as const) {
        await user.click(within(group).getByRole("radio", { name: label }));
        await eventually(() => expect(api.profiles.app.appIcon).toBe(value));
        expect((within(group).getByRole("radio", { name: label }) as HTMLInputElement).checked).toBe(true);
      }
      expect(api.profiles.app.theme).toBe("system");
      unmount();
    }
  });

  it("is not there without a Dock", async () => {
    on("Linux x86_64");
    const { dialog } = await open();
    expect(within(dialog).getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    expect(within(dialog).queryByRole("radiogroup", { name: "App icon" })).toBeNull();
  });
});
