// @vitest-environment jsdom
/**
 * The Settings sheet's layout and profile tools (option A, store doc
 * harvis/docs/decisions/axe-desktop-settings-design.md): the rail's two
 * scopes and their sections, the inspected profile's card, Copy Shell Env
 * and Open Portal on the profile it names, and an idle profile's note.
 * Rail navigation, scope and the save model are generated in
 * settings.mbt.test.tsx; each moved control's own behaviour is in
 * profiles/cli/updates/multi-node tests.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { goTo, inspect, openSettings, openNode, rail } from "../test/settings";

function twoProfiles() {
  const api = new MockApi();
  api.setProfiles({
    profiles: [
      ...api.profiles.profiles,
      { id: "hlab", name: "Home Lab", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} },
    ],
  });
  return api;
}

describe("Settings sheet", () => {
  it("splits the rail into Profile and Axe Desktop and opens on Connection", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    const nav = rail(dialog);
    expect(within(nav).getAllByRole("button").map((b) => b.textContent)).toEqual(["Connection", "Bots", "Nodes", "Runtimes", "Routing", "Notification Rules", "General", "Remote Control", "Voice", "Notifications", "CLI", "Privacy", "Updates"]);
    expect(nav.textContent).toContain("ProfilePer server");
    expect(nav.textContent).toContain("AxeThis Mac");
    // One profile: named, no picker.
    expect(within(nav).queryByRole("combobox")).toBeNull();
    expect(within(nav).getByTestId("settings-profile").textContent).toBe("This MacLocal · Active");
    expect(within(nav).getByRole("button", { name: "Connection" }).getAttribute("aria-current")).toBe("page");
    expect(within(dialog).getByRole("heading", { level: 2, name: "Connection" })).toBeTruthy();
    expect(within(dialog).getByTestId("settings-scope").textContent).toBe("Profile · This Mac");
    // An app section: no profile tools, no Save.
    await goTo(user, dialog, "General");
    expect(within(dialog).getByTestId("settings-scope").textContent).toBe("Axe · This Mac");
    expect(within(dialog).queryByRole("button", { name: "Copy Shell Env" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Open Portal ↗" })).toBeNull();
    expect(within(dialog).getByText("App settings apply immediately")).toBeTruthy();
  });

  it("acts on the active profile: Open Portal and Copy Shell Env", async () => {
    const api = new MockApi().setCli([{ path: "/usr/local/bin/axe", kind: "manual", onPath: true }]);
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Connection");
    await user.click(within(dialog).getByRole("button", { name: "Copy Shell Env" }));
    expect(api.calls.find((c) => c.method === "copyShellEnv")?.args).toEqual(["this-mac"]);
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe("Copied AXE_SERVER, AXE_CONFIG: paste it in a terminal to point axe at this profile"));
    await user.click(within(dialog).getByRole("button", { name: "Open Portal ↗" }));
    // Opens the Control Plane inside an embedded canvas browser pane instead of shelling out externally.
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    await eventually(() => expect(api.calls.some((c) => c.method === "browserMount")).toBe(true));
    expect(api.calls.filter((c) => c.method === "openPortal")).toHaveLength(0);
  });

  it("inspects an idle profile without switching, and switches only when asked", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    await inspect(user, dialog, "hlab");
    expect(api.calls.filter((c) => c.method === "switchProfile")).toEqual([]);
    expect(within(rail(dialog)).getByTestId("settings-profile").textContent).toBe("Home LabRemote · Idle");
    expect(within(dialog).getByTestId("settings-scope").textContent).toBe("Profile · Home Lab (idle)");
    expect(within(dialog).getByRole("note").textContent).toContain("Idle · nothing runs for this profile until it is active.");
    expect((within(dialog).getByRole("button", { name: "Open Portal ↗" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Copy Shell Env" }));
    expect(api.calls.find((c) => c.method === "copyShellEnv")?.args).toEqual(["hlab"]);
    await openNode(user, dialog);
    expect(within(dialog).getByTestId("local-node").textContent).toContain("Also run a local node on this Mac");
    await goTo(user, dialog, "Connection");

    await user.click(within(dialog).getByRole("button", { name: "Switch to this profile" }));
    expect(api.calls.filter((c) => c.method === "switchProfile").map((c) => c.args)).toEqual([["hlab"]]);
    await eventually(() => expect(within(rail(dialog)).getByTestId("settings-profile").textContent).toBe("Home LabRemote · Active"));
    expect(within(dialog).queryByRole("button", { name: "Switch to this profile" })).toBeNull();
    expect((within(dialog).getByRole("button", { name: "Open Portal ↗" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("names the reconnect when a save restarts the active profile", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    const name = within(dialog).getByLabelText("Profile name");
    await user.clear(name);
    await user.type(name, "Studio");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeTruthy();
    const listen = within(dialog).getByLabelText("Listen address");
    await user.clear(listen);
    await user.type(listen, "127.0.0.1:8791");
    await user.click(within(dialog).getByRole("button", { name: "Save & Reconnect" }));
    await eventually(() => expect(api.calls.find((c) => c.method === "updateProfile")?.args).toEqual(["this-mac", ["listen", "name"]]));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe("Saved. Reconnecting…"));
    expect(within(dialog).queryByRole("button", { name: /^Save/ })).toBeNull();
  });

  it("keeps the profile shown while its save is in flight", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    const name = within(dialog).getByLabelText("Profile name");
    await user.clear(name);
    await user.type(name, "Studio");
    api.holding.add("updateProfile");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await inspect(user, dialog, "hlab");
    expect(within(dialog).getByTestId("settings-scope").textContent).toBe("Profile · This Mac");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    act(() => api.release());
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe("Saved"));
    expect(within(dialog).getByTestId("settings-scope").textContent).toBe("Profile · Studio");
  });
});
