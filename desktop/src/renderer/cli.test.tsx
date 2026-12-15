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

const SYS = "/usr/local/bin/axe";
const USER = "/Users/me/.local/bin/axe";
const BREW = "/opt/homebrew/bin/axe";
const APPBIN = "/Applications/Axe Desktop.app/Contents/Resources/bin/axe";
const manual = (path: string): CliEntry => ({ path, kind: "manual", onPath: true });

async function openSettings(user: ReturnType<typeof mountApp>["user"]) {
  await user.click(await screen.findByRole("button", { name: /^Profile:/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Settings" }));
  return screen.findByRole("dialog", { name: "Settings" });
}

describe("First run: Install axe command in PATH", () => {
  it("is checked with no axe of the user's own, and installs before saving the profile", async () => {
    const api = new MockApi().noProfiles();
    const { user } = mountApp(api);
    const box = (await screen.findByRole("checkbox", { name: /Install axe command in PATH/ })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await user.click(screen.getByRole("button", { name: "Start Local" }));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const order = api.calls.map((c) => c.method).filter((m) => m === "installCli" || m === "createProfile");
    expect(order).toEqual(["installCli", "createProfile"]);
  });

  it("starts unchecked when a manual axe exists, and then leaves the shell alone", async () => {
    const api = new MockApi().noProfiles().setCli([manual(BREW)]);
    const { user } = mountApp(api);
    const box = (await screen.findByRole("checkbox", { name: /Install axe command in PATH/ })) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText("(your own axe stays first)")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Start Local" }));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(api.calls.some((c) => c.method === "installCli")).toBe(false);
  });

  it("stops with a message when both spots hold the user's own axe and they ticked the box", async () => {
    const api = new MockApi().noProfiles().setCli([manual(SYS), manual(USER)]);
    const { user } = mountApp(api);
    const box = (await screen.findByRole("checkbox", { name: /Install axe command in PATH/ })) as HTMLInputElement;
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Start Local" }));
    await eventually(() => expect(screen.getByRole("alert").textContent).toContain(`Left your own axe at ${SYS} as it is`));
    expect(api.calls.some((c) => c.method === "createProfile")).toBe(false);
  });

  it("is not offered once Desktop's axe is linked, or without a bundled axe", async () => {
    const api = new MockApi().noProfiles().setCli([{ path: SYS, kind: "bundled", target: APPBIN, onPath: true }]);
    mountApp(api);
    await screen.findByRole("button", { name: "Start Local" });
    await eventually(() => expect(api.calls.some((c) => c.method === "getCli")).toBe(true));
    expect(screen.queryByRole("checkbox", { name: /Install axe command in PATH/ })).toBeNull();
  });
});

describe("Settings: CLI PATH", () => {
  it("keeps a manual axe by default and switches only after confirming", async () => {
    const api = new MockApi().setCli([manual(SYS)]);
    const { user } = mountApp(api);
    const dialog = await openSettings(user);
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
    const dialog = await openSettings(user);
    await eventually(() => expect(within(dialog).getByText(`${BREW} comes first on your PATH and shadows Desktop's ${SYS}: a new terminal runs ${BREW}.`)).toBeTruthy());
    expect(within(dialog).getByRole("list", { name: "axe commands found" }).textContent).toContain("yours");
  });

  it("installs, and copies the shell env by name only", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    const dialog = await openSettings(user);
    await user.click(await within(dialog).findByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe(`Linked axe at ${SYS}`));
    await user.click(within(dialog).getByRole("button", { name: "Copy Shell Env" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toBe("Copied AXE_SERVER, AXE_CONFIG: paste it in a terminal to point axe at this profile"));
    expect(api.calls.find((c) => c.method === "copyShellEnv")?.args).toEqual(["this-mac"]);
  });
});

describe("Stale link banner", () => {
  it("offers one-click repair on launch", async () => {
    const api = new MockApi().setCli([{ path: SYS, kind: "stale", target: "/Users/me/Downloads/Axe Desktop.app/Contents/Resources/bin/axe", onPath: true }]);
    mountApp(api);
    const banner = await screen.findByTestId("cli-banner");
    expect(banner.textContent).toContain(`axe at ${SYS} points to an old Axe Desktop`);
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
    const dialog = await openSettings(user);
    await user.click(await within(dialog).findByRole("button", { name: "Install axe in PATH" }));
    await eventually(() => expect(within(dialog).getByRole("status").textContent).toContain(`Linked axe at ${USER}. /Users/me/.local/bin is not on your PATH: add this line to your shell profile`));
    expect(within(dialog).getByRole("status").textContent).toContain('export PATH="$HOME/.local/bin:$PATH"');
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(api.calls.some((c) => c.method === "copyPathLine")).toBe(true);
  });
});
