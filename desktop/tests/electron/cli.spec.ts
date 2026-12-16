/**
 * The `axe` command in PATH, end to end: the built app with a bundled axe
 * (`AXE_DESKTOP_BUNDLED_AXE`, as `Contents/Resources/bin/axe` in the
 * package) and a scratch "/usr/local/bin" (`AXE_DESKTOP_CLI_SYSTEM_DIR`).
 *
 * - No axe on PATH: the First-Run checkbox is checked; Start Local links
 *   the bundled axe, which then runs through the link and refuses
 *   `axe upgrade` (Desktop-managed).
 * - A manual axe on PATH: the checkbox starts unchecked, Start Local leaves
 *   the shell alone, and Settings names the user's own axe and copies the
 *   profile's shell env (no key on the clipboard).
 *
 * Needs a display: on a headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { axeBinary } from "./axe-server";

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "axe-desktop-cli-")));
  const home = join(root, "home");
  const sys = join(root, "usr-local-bin");
  const brew = join(root, "brew-bin");
  for (const d of [home, sys, brew]) mkdirSync(d, { recursive: true });
  // The package's layout: <App>.app/Contents/Resources/bin/axe.
  const bundled = join(root, "Axe Desktop.app/Contents/Resources/bin/axe");
  mkdirSync(resolve(bundled, ".."), { recursive: true });
  copyFileSync(axeBinary(), bundled);
  chmodSync(bundled, 0o755);
  return { root, home, sys, brew, bundled, userData: join(root, "user-data") };
}

async function launch(s: ReturnType<typeof scratch>, path: string[]): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: [...path, "/usr/bin", "/bin"].join(":"),
      HOME: s.home,
      SHELL: "/bin/sh",
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_DESKTOP_USER_DATA: s.userData,
      AXE_DESKTOP_BUNDLED_AXE: s.bundled,
      AXE_DESKTOP_CLI_SYSTEM_DIR: s.sys,
      AXE_DESKTOP_BASIC_KEYSTORE: "1",
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("heading", { name: "Welcome to Axe Desktop" })).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

test("no axe on PATH: the checkbox is on, Start Local links the bundled axe", async () => {
  const s = scratch();
  const { app, page } = await launch(s, [s.sys, s.brew]);
  const box = page.getByRole("checkbox", { name: /Install axe command in PATH/ });
  await expect(box).toBeChecked();
  await page.getByRole("button", { name: "Start Local" }).click();
  await expect(page.getByRole("button", { name: /^Profile:/ })).toBeVisible({ timeout: 30_000 });
  const link = join(s.sys, "axe");
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readlinkSync(link)).toBe(s.bundled);
  await app.close();
  // The link runs the bundled axe, which leaves its own upgrades to the app.
  expect(execFileSync(link, ["--version"], { encoding: "utf8" })).toMatch(/^axe \d/);
  let out = "";
  try {
    execFileSync(link, ["upgrade"], { encoding: "utf8", stdio: "pipe", env: { HOME: s.home, PATH: "/usr/bin:/bin", AXE_RELEASE_API: "http://127.0.0.1:1" } });
  } catch (e) {
    out = String((e as { stderr?: string }).stderr);
  }
  expect(out).toContain("axe is managed by Axe Desktop; update via Axe Desktop → Check for Updates");
});

test("a manual axe on PATH: the checkbox starts off and Settings keeps it", async () => {
  const s = scratch();
  const manual = join(s.brew, "axe");
  writeFileSync(manual, "#!/bin/sh\necho manual\n", { mode: 0o755 });
  const { app, page } = await launch(s, [s.brew, s.sys]);
  const box = page.getByRole("checkbox", { name: /Install axe command in PATH/ });
  await expect(box).not.toBeChecked();
  await page.getByRole("button", { name: "Start Local" }).click();
  await page.getByRole("button", { name: /^Profile:/ }).click({ timeout: 30_000 });
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const rail = dialog.getByRole("navigation", { name: "Settings sections" });
  await rail.getByRole("button", { name: "CLI" }).click();
  await expect(dialog.getByTestId("cli")).toHaveText(`Your own axe (${manual})`);
  // Copy Shell Env is a profile tool.
  await rail.getByRole("button", { name: "Connection" }).click();
  await dialog.getByRole("button", { name: "Copy Shell Env" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Copied AXE_SERVER, AXE_CONFIG: paste it in a terminal to point axe at this profile");
  const clip = await app.evaluate(({ clipboard }) => clipboard.readText());
  expect(clip).toContain("export AXE_SERVER=http://127.0.0.1:8790");
  expect(clip).toMatch(/export AXE_CONFIG=.*\/server\/config\.toml/);
  await app.close();
  expect(readFileSync(manual, "utf8")).toBe("#!/bin/sh\necho manual\n");
  expect(existsSync(join(s.sys, "axe"))).toBe(false);
});
