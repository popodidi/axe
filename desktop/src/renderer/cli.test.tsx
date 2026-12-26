// @vitest-environment jsdom
/**
 * The `axe` command in PATH in the real renderer on a MockApi: the
 * first-run checkbox (checked unless the user's own axe is found), the
 * Settings CLI PATH row (what a new terminal runs, the shadowing warning,
 * Install, the explicit switch with its confirmation, Copy Shell Env) and
 * the launch banner that repairs a stale link.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CliEntry } from "../shared/cli";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { goTo, openSettings } from "../test/settings";

const SYS = "/usr/local/bin/axe";
const USER = "/Users/me/.local/bin/axe";
const BREW = "/opt/homebrew/bin/axe";
const APPBIN = "/Applications/Axe Desktop.app/Contents/Resources/bin/axe";
const manual = (path: string): CliEntry => ({ path, kind: "manual", onPath: true });

describe("Settings: CLI PATH", () => {
  it("keeps a manual axe by default and switches only after confirming", async () => {
    const api = new MockApi().setCli([manual(SYS)]);
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "CLI");
    const row = await within(dialog).findByTestId("cli");
    expect(row.textContent).toBe(`Your own axe (${SYS})`);
    expect(within(dialog).getByText("Keeping yours (Desktop runs its own for local daemons)")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Use Desktop's axe…" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Use Desktop's axe?" });
    expect(confirm.textContent).toContain(`Your axe at ${SYS} moves to ${SYS}.bak`);
    expect(api.calls.some((c) => c.method === "installCli")).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Use Desktop's axe" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe(`Linked axe at ${SYS} (yours is kept as ${SYS}.bak)`));
    expect(api.calls.find((c) => c.method === "installCli")?.args).toEqual([{ replaceManual: true }]);
    expect(within(dialog).getByTestId("cli").textContent).toBe(`Desktop's axe (${SYS})`);
  });

  it("warns when another axe shadows Desktop's", async () => {
    const api = new MockApi().setCli([manual(BREW), { path: SYS, kind: "bundled", target: APPBIN, onPath: true }]);
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "CLI");
    await eventually(() => expect(within(dialog).getByText(`${BREW} comes first on your PATH and shadows Desktop's ${SYS}: a new terminal runs ${BREW}.`)).toBeTruthy());
    expect(within(dialog).getByRole("list", { name: "axe commands found" }).textContent).toContain("yours");
  });

  it("installs, and copies the shell env by name only", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "CLI");
    await user.click(await within(dialog).findByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe(`Linked axe at ${SYS}`));
    // Copy Shell Env is a profile tool: in the profile views' header.
    expect(within(dialog).queryByRole("button", { name: "Copy Shell Env" })).toBeNull();
    await goTo(user, dialog, "Connection");
    await user.click(within(dialog).getByRole("button", { name: "Copy Shell Env" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe("Copied AXE_SERVER, AXE_CONFIG: paste it in a terminal to point axe at this profile"));
    expect(api.calls.find((c) => c.method === "copyShellEnv")?.args).toEqual(["this-mac"]);
  });

  it("offers the install where a terminal is first wanted: after Copy Shell Env, with no axe there", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "Connection");
    await user.click(within(dialog).getByRole("button", { name: "Copy Shell Env" }));
    await user.click(await within(dialog).findByRole("button", { name: "Install it…" }));
    await user.click(await within(dialog).findByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(dialog).getByTestId("cli").textContent).toBe(`Desktop's axe (${SYS})`));
  });
});

describe("Stale link banner", () => {
  it("offers one-click repair on launch", async () => {
    const api = new MockApi().setCli([{ path: SYS, kind: "stale", target: "/Users/me/Downloads/Axe Desktop.app/Contents/Resources/bin/axe", onPath: true }]);
    mountApp(api);
    const banner = await screen.findByTestId("cli-banner");
    expect(banner.textContent).toContain(`axe at ${SYS} points to an old Axe`);
    fireEvent.click(within(banner).getByRole("button", { name: "Repair" }));
    await eventually(() => expect(screen.queryByTestId("cli-banner")).toBeNull());
    expect(api.cli.entries[0]?.kind).toBe("bundled");
  });
});

describe("Settings: off PATH", () => {
  it("hands over the PATH line when the link lands in ~/.local/bin off PATH", async () => {
    const api = new MockApi().setCli([manual(SYS)]);
    api.cli.userDirOnPath = false;
    const install = api.installCli.bind(api);
    api.installCli = async (o) => {
      const r = await install(o);
      if (r.ok && r.value.outcome === "installed") r.value = { ...r.value, offPath: true, status: { ...r.value.status, userDirOnPath: false } };
      return r;
    };
    // Shadowed by the manual axe in /usr/local/bin; Desktop's lands in ~/.local/bin.
    const { user } = mountApp(api);
    const dialog = await openSettings(user, "CLI");
    await user.click(await within(dialog).findByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toContain(`Linked axe at ${USER}. /Users/me/.local/bin is not on your PATH: add this line to your shell profile`));
    expect(within(dialog).getByRole("status").textContent).toContain('export PATH="$HOME/.local/bin:$PATH"');
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(api.calls.some((c) => c.method === "copyPathLine")).toBe(true);
  });
});
