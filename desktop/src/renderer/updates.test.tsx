// @vitest-environment jsdom
/**
 * Desktop's own updates in the real renderer on a MockApi: the banner
 * above the HUD (unsigned: "Update available — Download DMG ↗"; signed:
 * "Update ready — Restart to install"), and Settings → Updates (the
 * channel, locked by AXE_DESKTOP_CHANNEL; Check Now; why a newer build is
 * held back). No URL crosses: both actions are calls into Main.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { UpdateRelease } from "../shared/updates";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { openSettings } from "../test/settings";

const BETA: UpdateRelease = { version: "0.13.0", channel: "beta", page: "https://github.com/popodidi/axe/releases/tag/v0.13.0", schema: 53 };


describe("update banner", () => {
  it("unsigned: shows the newer release and opens its DMG through Main", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(screen.queryByTestId("update-banner")).toBeNull();
    await act(async () => void api.setUpdates({ phase: "available", release: BETA }));
    const banner = await screen.findByTestId("update-banner");
    expect(banner.textContent).toBe("Update available (v0.13.0)—Download DMG ↗");
    expect(banner.innerHTML).not.toContain("https://");
    await user.click(within(banner).getByRole("button", { name: "Download DMG ↗" }));
    expect(api.calls.map((c) => c.method)).toContain("downloadUpdate");
    expect(api.calls.map((c) => c.method)).not.toContain("installUpdate");
  });

  it("signed: Restart to install once downloaded; nothing while it downloads, held or failed", async () => {
    const api = new MockApi();
    api.setUpdates({ mode: "signed" });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    for (const phase of ["downloading", "held", "error", "checking", "up_to_date"] as const) {
      await act(async () => void api.setUpdates({ phase, release: BETA }));
      expect(screen.queryByTestId("update-banner")).toBeNull();
    }
    await act(async () => void api.setUpdates({ phase: "ready", release: BETA }));
    const banner = await screen.findByTestId("update-banner");
    expect(banner.textContent).toBe("Update ready (v0.13.0)—Restart to install");
    await user.click(within(banner).getByRole("button", { name: "Restart to install" }));
    expect(api.calls.map((c) => c.method)).toContain("installUpdate");
  });

  it("an action Main refuses says why in the banner", async () => {
    const api = new MockApi();
    api.setUpdates({ phase: "available", release: BETA });
    api.failing.set("downloadUpdate", { status: 409, error: "No update to download" });
    const { user } = mountApp(api);
    const banner = await screen.findByTestId("update-banner");
    await user.click(within(banner).getByRole("button", { name: "Download DMG ↗" }));
    await eventually(() => expect(banner.textContent).toContain("No update to download"));
  });
});

describe("Settings → Updates", () => {
  it("switches the channel, checks now and offers the DMG", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Up to date");
    expect(within(dialog).getByTestId("update-detail").textContent).toContain("v0.12.0");
    await user.click(within(dialog).getByRole("radio", { name: "Edge" }));
    expect(api.profiles.app.updateChannel).toBe("edge");
    await eventually(() => expect(api.updates.channel).toBe("edge"));
    api.nextRelease = { version: "0.13.0-edge.42.ab12cd3", channel: "edge", page: "https://github.com/popodidi/axe/releases/tag/edge", schema: 53 };
    await user.click(within(dialog).getByRole("button", { name: "Check Now" }));
    await eventually(() => {
      expect(within(dialog).getByTestId("update-status").textContent).toBe("Update available");
      expect(within(dialog).getByTestId("update-detail").textContent).toContain("v0.13.0-edge.42.ab12cd3 — download the DMG and drag Axe Desktop into Applications");
    });
    await user.click(within(dialog).getByRole("button", { name: "Download DMG ↗" }));
    expect(api.calls.filter((c) => c.method === "downloadUpdate")).toHaveLength(1);
  });

  it("AXE_DESKTOP_CHANNEL locks the channel; a held release says why", async () => {
    const api = new MockApi();
    api.setUpdates({ channel: "edge", channelFrom: "env", phase: "held", release: BETA, held: { local: 55, remote: 53 } });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect((within(dialog).getByRole("radio", { name: "Edge" }) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByRole("radio", { name: "Beta" }) as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByText("Set by AXE_DESKTOP_CHANNEL for this launch")).toBeTruthy();
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Update held");
    expect(within(dialog).getByTestId("update-detail").textContent).toMatch(/^v0.13.0 is not offered: its database schema \(53\) is older than this Mac's \(55\)/);
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });

  it("a development build does not check", async () => {
    const api = new MockApi();
    api.setUpdates({ mode: "off", phase: "idle" });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Updates are checked in the installed app");
    expect((within(dialog).getByRole("button", { name: "Check Now" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("opens Settings → Updates on Main's open-settings push and surfaces checking, up-to-date, ready, and error states", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    await act(async () => {
      api.setUpdates({ phase: "checking" });
      api.emitOpenSettings("updates");
    });
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Checking…");

    await act(async () => void api.setUpdates({ phase: "up_to_date" }));
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Up to date");

    await act(async () => void api.setUpdates({ mode: "signed", phase: "ready", release: BETA }));
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Update ready");
    expect(within(dialog).getByRole("button", { name: "Restart to install" })).toBeTruthy();

    await act(async () => void api.setUpdates({ phase: "error", release: null, error: "GitHub is unreachable" }));
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Update check failed");
    expect(within(dialog).getByTestId("update-detail").textContent).toContain("GitHub is unreachable");
  });
});
