/**
 * Profiles end to end: the built app with no `AXE_SERVER`, a real axe
 * behind HTTPS (a test CA trusted only in the app's scratch HOME). The
 * first run connects a Remote profile with a real API key, the
 * chat works over the TLS socket, `profiles.json` is 0600 and holds only
 * ciphertext; a second (local) profile becomes the only active one (the
 * remote socket closes); switching back reconnects; a restart comes back on
 * the saved active profile. Throughout, the key never reaches the renderer:
 * not the DOM, the console, renderer storage, `window.axe` answers, nor the
 * IPC trace of every reply and push Main sent.
 *
 * Needs a display: on a headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { TlsProxy, makeCerts, trustInNss } from "./tls-proxy";

const axe = new LocalAxe();
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-profiles-"));
const trace = join(userData, "..", `${userData.split("/").at(-1)}-ipc.jsonl`);
const home = join(axe.dir, "profiles-home");
let proxy: TlsProxy;
let key = "";
let ca = "";
const consoleLines: string[] = [];

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_DESKTOP_USER_DATA: userData,
      AXE_DESKTOP_IPC_TRACE: trace,
      NODE_EXTRA_CA_CERTS: ca,
      // Linux hosts without a keyring: the basic store stands in for the
      // Keychain (labelled weak); without it the app refuses keys.
      AXE_DESKTOP_BASIC_KEYSTORE: "1",
    },
  });
  const page = await app.firstWindow();
  page.on("console", (m) => consoleLines.push(m.text()));
  return { app, page };
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  await axe.api("POST", "/api/chats/pair", { with: "cos" });
  key = (JSON.parse(axe.cli("token", "create", "--label", "desktop-e2e", "--json")) as { secret: string }).secret;
  expect(key, "axe token create printed a key").not.toBe("");
  mkdirSync(home, { recursive: true });
  const certs = makeCerts(join(axe.dir, "tls"));
  ca = certs.ca;
  trustInNss(home, certs.ca);
  proxy = new TlsProxy(axe.url, certs);
  await proxy.start();
});

test.afterAll(() => {
  proxy?.stop();
  axe.stop();
});

/** The key is nowhere the renderer or the IPC boundary can see. */
async function noLeak(page: Page) {
  const seen = await page.evaluate(async () => {
    const w = window as unknown as { axe: { getProfiles(): Promise<unknown>; getState(): Promise<unknown> } };
    return JSON.stringify({
      html: document.documentElement.outerHTML,
      inputs: [...document.querySelectorAll("input")].map((i) => i.value),
      local: { ...localStorage },
      session: { ...sessionStorage },
      cookie: document.cookie,
      profiles: await w.axe.getProfiles(),
      state: await w.axe.getState(),
    });
  });
  expect(seen).not.toContain(key);
  expect(consoleLines.join("\n")).not.toContain(key);
  const ipc = readFileSync(trace, "utf8");
  expect(ipc.length).toBeGreaterThan(0);
  expect(ipc).not.toContain(key);
  const file = join(userData, "profiles.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).not.toContain(key);
}

test("first run over HTTPS, one active profile, switch and restart, no key leaks", async () => {
  let { app, page } = await launch();
  await expect(page.getByRole("heading", { name: "Connect your AI account" })).toBeVisible({ timeout: 30_000 });

  await page.getByRole("button", { name: "Use Axe Cloud or your own server" }).click();
  await page.getByLabel("Address").fill(proxy.url);
  await page.getByLabel("API key").fill(key);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: /^Profile: localhost:/ })).toBeVisible();
  // The key went to the server (TLS), as a bearer token from Main.
  expect(proxy.auth.has(`Bearer ${key}`)).toBe(true);
  expect(proxy.upgrades.size).toBe(1);

  // The chat works over the TLS socket.
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("hello over https");
  await composer.press("Enter");
  await expect(page.locator("article").filter({ hasText: "hello over https" })).toHaveCount(1);
  await noLeak(page);

  // Settings shows the key as stored, never its value.
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByLabel("API Key")).toHaveValue("");
  await expect(settings.getByLabel("API Key")).toHaveAttribute("placeholder", "A key is stored; type a new one to replace it");
  await settings.getByRole("button", { name: "Test Connection" }).click();
  await expect(page.getByText(/^Connected to localhost:/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);

  // A second profile, local: it becomes the only active one.
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "+ New Profile" }).click();
  await page.getByRole("dialog", { name: "New Profile" }).getByRole("button", { name: "Start Local" }).click();
  await expect(page.getByRole("button", { name: "Profile: This Mac" })).toBeVisible();
  await expect.poll(() => proxy.upgrades.size).toBe(0);
  await page.getByRole("button", { name: "Profile: This Mac" }).click();
  // In use, and nothing answers there: this test runs no server on it.
  await expect(page.getByRole("menuitem", { name: /This Mac.*Offline/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /localhost.*Idle/ })).toBeVisible();

  // Back to the remote one.
  await page.getByRole("menuitem", { name: /localhost/ }).click();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => proxy.upgrades.size).toBe(1);
  await expect(page.locator("article").filter({ hasText: "hello over https" })).toHaveCount(1);

  // Toggle theme from the title bar and verify it persists across restart.
  const themeBtn = page.getByTestId("chrome-theme");
  const initialLabel = await themeBtn.getAttribute("aria-label");
  const wantLight = initialLabel === "Switch to light theme";
  await themeBtn.click();
  if (wantLight) await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  else await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);

  // A restart comes back on the saved active profile and saved theme, no first run.
  await app.close();
  await expect.poll(() => proxy.upgrades.size).toBe(0);
  ({ app, page } = await launch());
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("first-run")).toHaveCount(0);
  if (wantLight) await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  else await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
  const savedSettings = JSON.parse(readFileSync(join(userData, "settings.json"), "utf8")) as { theme: string };
  expect(savedSettings.theme).toBe(wantLight ? "light" : "dark");
  await expect.poll(() => proxy.upgrades.size).toBe(1);
  await noLeak(page);
  const saved = JSON.parse(readFileSync(join(userData, "profiles.json"), "utf8")) as { profiles: { name: string }[]; active: string };
  expect(saved.profiles.map((p) => p.name)).toEqual([new URL(proxy.url).host, "This Mac"]);
  await app.close();
});
