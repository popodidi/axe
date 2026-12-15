// @vitest-environment jsdom
/**
 * The `axe` command in the real renderer on a MockApi: the First-Run
 * "Install axe command in PATH" checkbox (checked unless a manual axe
 * exists, never offered without a bundle), Settings → CLI PATH (install,
 * the confirmed switch from a manual axe with Keep Manual as the way out,
 * the shadowing and not-on-PATH warnings, Copy Shell Env) and the launch
 * banner that repairs a stale link.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CliEntry } from "../shared/cli";
import { BUNDLED, MockApi, TARGETS, cliStatus } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const manual = (path: string, onPath = true): CliEntry => ({ path, kind: "manual", onPath, writable: true });
const ours = (path: string, onPath = true): CliEntry => ({ path, kind: "ours", onPath, writable: true, link: BUNDLED });

async function openCliSettings(api: MockApi) {
  const r = mountApp(api);
  await eventually(() => expect(screen.getByRole("button", { name: /Profile:/ })).toBeTruthy());
  await r.user.click(screen.getByRole("button", { name: /Profile:/ }));
  await r.user.click(await screen.findByRole("menuitem", { name: "Settings" }));
  await eventually(() => expect(screen.getByTestId("cli-path")).toBeTruthy());
  return r;
}

describe("First run: Install axe command in PATH", () => {
  it("is checked by default and links after Start Local", async () => {
    const api = new MockApi().noProfiles();
    const { user } = mountApp(api);
    const box = (await screen.findByRole("checkbox", { name: /Install axe command in PATH/ })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await user.click(screen.getByRole("button", { name: "Start Local" }));
    await eventually(() => expect(api.calls.some((c) => c.method === "installCli")).toBe(true));
    expect(api.calls.find((c) => c.method === "installCli")?.args).toEqual([{ replace: false }]);
    expect(api.calls.findIndex((c) => c.method === "createProfile")).toBeLessThan(api.calls.findIndex((c) => c.method === "installCli"));
    expect(api.cli.installed).toBe(TARGETS.system);
  });

  it("is unchecked when a manual axe exists, and then installs nothing", async () => {
    const api = new MockApi().noProfiles();
    api.cli = cliStatus([manual("/Users/me/.local/bin/axe")]);
    const { user } = mountApp(api);
    const box = (await screen.findByRole("checkbox", { name: /Install axe command in PATH/ })) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/Your own axe is kept \(\/Users\/me\/.local\/bin\/axe\)/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Start Local" }));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(api.calls.some((c) => c.method === "installCli")).toBe(false);
  });

  it("is not offered without a bundled axe or when already installed", async () => {
    for (const status of [cliStatus([], null), cliStatus([ours(TARGETS.system)])]) {
      const api = new MockApi().noProfiles();
      api.cli = status;
      mountApp(api);
      await screen.findByRole("button", { name: "Start Local" });
      await eventually(() => expect(api.calls.some((c) => c.method === "getCliStatus")).toBe(true));
      expect(screen.queryByRole("checkbox", { name: /Install axe command in PATH/ })).toBeNull();
    }
  });
});

describe("Settings → CLI PATH", () => {
  it("installs, then says where axe runs from", async () => {
    const api = new MockApi();
    const { user } = await openCliSettings(api);
    const cli = screen.getByTestId("cli-path");
    expect(within(cli).getByRole("status").textContent).toMatch(/Not installed/);
    await user.click(within(cli).getByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(cli).getByRole("status").textContent).toBe(`Installed: ${TARGETS.system} runs Axe Desktop's axe`));
    expect(within(cli).getByText(`Linked ${TARGETS.system}`)).toBeTruthy();
    expect(within(cli).queryByRole("button", { name: "Install axe in PATH" })).toBeNull();
  });

  it("keeps a manual axe unless the switch is confirmed, then backs it up", async () => {
    const api = new MockApi();
    api.cli = cliStatus([manual(TARGETS.user)]);
    const { user } = await openCliSettings(api);
    const cli = screen.getByTestId("cli-path");
    expect(within(cli).getByRole("status").textContent).toMatch(/Your shell runs your own axe/);
    expect(within(cli).queryByRole("button", { name: "Install axe in PATH" })).toBeNull();

    await user.click(within(cli).getByRole("button", { name: "Use Desktop's axe" }));
    let dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(`${TARGETS.user} becomes a link to Axe Desktop's axe; your current file is kept beside it as axe.bak`);
    await user.click(within(dialog).getByRole("button", { name: "Keep Manual" }));
    await eventually(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.calls.some((c) => c.method === "installCli")).toBe(false);

    await user.click(within(cli).getByRole("button", { name: "Use Desktop's axe" }));
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Use Desktop's axe" }));
    await eventually(() => expect(within(cli).getByText(`Linked ${TARGETS.user} (your axe is kept as ${TARGETS.user}.bak)`)).toBeTruthy());
    expect(api.calls.filter((c) => c.method === "installCli").map((c) => c.args)).toEqual([[{ replace: true }]]);
  });

  it("warns when another axe shadows Desktop's, or its folder is not on PATH", async () => {
    const api = new MockApi();
    api.cli = cliStatus([manual("/Users/me/.local/bin/axe"), ours(TARGETS.system)]);
    await openCliSettings(api);
    let status = within(screen.getByTestId("cli-path")).getByRole("status");
    expect(status.textContent).toBe(`Linked at ${TARGETS.system}, but your shell runs /Users/me/.local/bin/axe first: it shadows Axe Desktop's axe`);
    expect(status.hasAttribute("data-shadowed")).toBe(true);

    const api2 = new MockApi();
    api2.cli = cliStatus([ours(TARGETS.user, false)]);
    await openCliSettings(api2);
    status = within(screen.getByTestId("cli-path")).getByRole("status");
    expect(status.textContent).toMatch(/not on your PATH/);
    expect(screen.getByText(`export PATH="/Users/me/.local/bin:$PATH"`)).toBeTruthy();
  });

  it("copies the active profile's shell env", async () => {
    const api = new MockApi();
    const { user } = await openCliSettings(api);
    await user.click(within(screen.getByTestId("cli-path")).getByRole("button", { name: "Copy Shell Env" }));
    await eventually(() => expect(api.copied.length).toBe(1));
    expect(screen.getByText(/Copied AXE_SERVER/)).toBeTruthy();
  });

  it("shows a refusal from Main", async () => {
    const api = new MockApi();
    api.failing.set("installCli", { status: 403, error: "Neither /usr/local/bin nor ~/.local/bin is writable" });
    const { user } = await openCliSettings(api);
    await user.click(within(screen.getByTestId("cli-path")).getByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(screen.getByTestId("cli-path")).getByRole("alert").textContent).toMatch(/Neither/));
  });
});

describe("Stale link on launch", () => {
  it("offers a one-click Repair", async () => {
    const api = new MockApi();
    api.cli = cliStatus([{ path: TARGETS.system, kind: "stale", onPath: false, writable: true, link: "/Users/me/Downloads/Axe Desktop.app/Contents/Resources/bin/axe" }]);
    mountApp(api);
    const banner = await screen.findByTestId("cli-stale");
    expect(banner.textContent).toContain(`${TARGETS.system} points to an Axe Desktop that is not this one`);
    fireEvent.click(within(banner).getByRole("button", { name: "Repair" }));
    await eventually(() => expect(screen.queryByTestId("cli-stale")).toBeNull());
    expect(api.cli.installed).toBe(TARGETS.system);
  });

  it("stays quiet when Desktop cannot fix it itself", async () => {
    const api = new MockApi();
    api.cli = cliStatus([{ path: TARGETS.system, kind: "stale", onPath: false, writable: false }]);
    mountApp(api);
    await eventually(() => expect(api.calls.some((c) => c.method === "getCliStatus")).toBe(true));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(screen.queryByTestId("cli-stale")).toBeNull();
  });
});
