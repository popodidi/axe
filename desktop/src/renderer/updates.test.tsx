// @vitest-environment jsdom
/**
 * Desktop's own updates in the real renderer on a MockApi: the banner
 * above the HUD (unsigned: "Update available — Download DMG ↗"; signed:
 * "Update ready — Restart to install"), Settings → Updates (the app's
 * channel, no switch; Check Now; why a newer build is held back or waits
 * for the server; another profile's server that stops below the offer),
 * and the HUD when the active server is outside this app's range or is a
 * stable server Axe Edge does not speak to. No URL crosses for updates:
 * both actions are calls into Main.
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

  it("signed, download failed: Retry, then Downloading, and no DMG", async () => {
    const api = new MockApi();
    api.setUpdates({ mode: "signed", phase: "failed", release: BETA, failure: { count: 2, reason: "The connection was interrupted." } });
    const { user } = mountApp(api);
    const banner = await screen.findByTestId("update-banner");
    expect(banner.textContent).toBe("Update download failed (v0.13.0)—Retry");
    await user.click(within(banner).getByRole("button", { name: "Retry" }));
    expect(api.calls.map((c) => c.method)).toContain("checkUpdates");
    expect(api.calls.map((c) => c.method)).not.toContain("downloadUpdate");
    await act(async () => void api.setUpdates({ phase: "downloading", release: BETA, failure: { count: 2, reason: "The connection was interrupted." } }));
    expect(screen.getByTestId("update-banner").textContent).toBe("Update (v0.13.0)—Downloading…");
    expect(within(screen.getByTestId("update-banner")).queryByRole("button")).toBeNull();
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
  it("shows the app's channel with no switch, checks now and offers the DMG", async () => {
    const api = new MockApi();
    api.setUpdates({ channel: "edge" });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Up to date");
    expect(within(dialog).getByTestId("update-detail").textContent).toContain("v0.12.0");
    expect(within(dialog).getByTestId("update-channel").textContent).toBe("Edge");
    expect(within(dialog).queryByRole("radiogroup", { name: "Update channel" })).toBeNull();
    api.nextRelease = { version: "0.13.0-edge.42.ab12cd3", channel: "edge", page: "https://github.com/popodidi/axe/releases/tag/edge", schema: 53 };
    await user.click(within(dialog).getByRole("button", { name: "Check Now" }));
    await eventually(() => {
      expect(within(dialog).getByTestId("update-status").textContent).toBe("Update available");
      expect(within(dialog).getByTestId("update-detail").textContent).toContain("v0.13.0-edge.42.ab12cd3 — download the DMG and drag Axe into Applications");
    });
    await user.click(within(dialog).getByRole("button", { name: "Download DMG ↗" }));
    expect(api.calls.filter((c) => c.method === "downloadUpdate")).toHaveLength(1);
  });

  it("a failed download: why, Retry, and from the second in a row a manual link", async () => {
    const api = new MockApi();
    const reason = "The connection was interrupted.";
    api.setUpdates({ mode: "signed", phase: "failed", release: BETA, failure: { count: 1, reason } });
    api.nextRelease = BETA;
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Download failed");
    expect(within(dialog).getByTestId("update-failure").textContent).toBe(reason);
    expect(within(dialog).queryByTestId("update-last-error")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Download/ })).toBeNull();
    await act(async () => void api.setUpdates({ failure: { count: 2, reason } }));
    await user.click(within(dialog).getByRole("button", { name: "Download manually ↗" }));
    expect(api.calls.filter((c) => c.method === "downloadUpdate")).toHaveLength(1);
    await act(async () => void api.setUpdates({ phase: "downloading" }));
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Downloading update…");
    expect(within(dialog).queryByTestId("update-failure")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => void api.setUpdates({ phase: "failed" }));
    await user.click(within(dialog).getByRole("button", { name: "Retry" }));
    await eventually(() => expect(within(dialog).getByTestId("update-status").textContent).toBe("Update ready"));
  });

  it("a held release says why", async () => {
    const api = new MockApi();
    api.setUpdates({ phase: "held", release: BETA, held: { local: 55, remote: 53 } });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-channel").textContent).toBe("Stable");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Update held");
    expect(within(dialog).getByTestId("update-detail").textContent).toMatch(/^v0.13.0 is not offered: its database schema \(53\) is older than this Mac's \(55\)/);
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });

  it("Axe for someone who chose Edge: edge builds now ship as Axe Edge, with its DMG, no banner", async () => {
    const api = new MockApi();
    const edge: UpdateRelease = { version: "0.17.0-edge.383.ab12cd3", channel: "edge", page: "https://github.com/popodidi/axe/releases/tag/edge", schema: null };
    api.setUpdates({ phase: "moved", release: edge });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(screen.queryByTestId("update-banner")).toBeNull();
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-channel").textContent).toBe("Stable");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Edge builds now ship as Axe Edge");
    expect(within(dialog).getByTestId("update-detail").textContent).toContain("Axe Edge v0.17.0-edge.383.ab12cd3 installs beside Axe and offers to bring your profiles over. Axe stays on releases (v0.12.0).");
    expect(within(dialog).queryByRole("button", { name: "Download DMG ↗" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Download Axe Edge ↗" }));
    expect(api.calls.filter((c) => c.method === "downloadUpdate")).toHaveLength(1);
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

const RANGE = { min: "0.11.0", max: "0.13.0", recommended: "0.12.4" };

describe("server range", () => {
  it("in range with a newer release past it: up to date for the server, the newer one waits", async () => {
    const api = new MockApi();
    api.setUpdates({ server: { profile: "cloud", host: "cloud.example", range: RANGE, fit: "in_range" }, capped: { latest: "0.13.0", host: "cloud.example", max: "0.13.0" } });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Up to date");
    expect(within(dialog).getByTestId("update-detail").textContent).toContain("Up to date for cloud.example (0.12.0). Axe 0.13.0 is available once cloud.example updates.");
    expect(within(dialog).queryByTestId("update-range")).toBeNull();
    expect(screen.queryByTestId("update-banner")).toBeNull();
  });

  it("out of range, both directions: says who to update", async () => {
    const api = new MockApi();
    api.setUpdates({ server: { profile: "cloud", host: "cloud.example", range: { ...RANGE, min: "0.12.1" }, fit: "app_too_old" }, phase: "available", release: { ...BETA, version: "0.12.4" } });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-range").textContent).toBe("Update Axe to connect to cloud.example: it requires Axe 0.12.1 or newer (you have 0.12.0).");
    await act(async () => void api.setUpdates({ server: { profile: "cloud", host: "cloud.example", range: { ...RANGE, max: "0.12.0" }, fit: "server_too_old" }, phase: "up_to_date", release: null }));
    expect(within(dialog).getByTestId("update-range").textContent).toBe("Update server cloud.example to connect: Axe 0.12.0 is newer than it supports (up to 0.12.0).");
  });

  it("several profiles: the offer names the other profile whose server stops below it", async () => {
    const api = new MockApi();
    api.setUpdates({
      server: { profile: "cloud", host: "cloud.example", range: { ...RANGE, max: "0.14.0" }, fit: "in_range" },
      phase: "available",
      release: BETA,
      elsewhere: [{ profile: "pilot", host: "pilot.example", range: RANGE }],
    });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user, "Updates");
    expect(within(dialog).getByTestId("update-status").textContent).toBe("Update available");
    expect(within(dialog).getByTestId("update-elsewhere").textContent).toBe("v0.13.0 is newer than pilot (pilot.example, up to 0.13.0) supports: update that server before switching to it.");
  });
});

describe("HUD outside the server's range", () => {
  it("Axe too old: Update Axe to connect, and Download update downloads the offer", async () => {
    const api = new MockApi();
    api.setUpdates({ phase: "available", release: { ...BETA, version: "0.12.4" } });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () => void api.setConn({ status: "client_too_old", host: "cloud.example", detail: "cloud.example requires Axe 0.12.1 or newer (you have 0.12.0)." }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Update Axe to connect to cloud.example")).toBeTruthy();
    expect(within(alert).getByText("cloud.example requires Axe 0.12.1 or newer (you have 0.12.0).")).toBeTruthy();
    await user.click(within(alert).getByRole("button", { name: "Download update" }));
    expect(api.calls.map((c) => c.method)).toContain("downloadUpdate");
  });

  it("server too old: Update server to connect, with the upgrade guide and Switch profile", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () =>
      void api.setConn({ status: "server_too_old", host: "cloud.example", detail: "Axe 0.12.0 is newer than cloud.example supports (up to 0.12.0). Update the server or switch profiles." }),
    );
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Update server cloud.example to connect")).toBeTruthy();
    await user.click(within(alert).getByRole("button", { name: "Upgrade guide ↗" }));
    expect(api.calls.find((c) => c.method === "openExternal")?.args[0]).toMatch(/^https:\/\/github\.com\/popodidi\/axe\//);
    expect(within(alert).getByRole("button", { name: "Switch profile" })).toBeTruthy();
  });

  it("Axe Edge on a stable server of another protocol: Use Axe (stable), Open in Axe or Download Axe", async () => {
    const api = new MockApi();
    api.setUpdates({ channel: "edge" });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await act(async () =>
      void api.setConn({
        status: "use_stable",
        host: "cloud.example",
        detail: "cloud.example runs stable 0.12.4 (protocol 2); Axe Edge speaks protocol 3. Open this server in Axe, or upgrade cloud.example to edge.",
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Use Axe (stable) for cloud.example")).toBeTruthy();
    await user.click(within(alert).getByRole("button", { name: "Open in Axe" }));
    expect(api.calls.filter((c) => c.method === "openExternal").map((c) => c.args[0])).toContain("axe-desktop://open");
    expect(within(alert).getByRole("button", { name: "Download Axe ↗" })).toBeTruthy();
  });
});
