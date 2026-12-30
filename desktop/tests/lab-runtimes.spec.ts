/**
 * Settings → Runtimes in real Chromium, light and dark, at a usual window and
 * the smallest one: every tab of the rail in sight, nothing wider than the
 * pane, each row's button in reach beside long names, and the pages of a
 * runtime inside the same pane.
 */
import { expect, test, type Page } from "@playwright/test";

const FP = "SHA256:171b 9d5f 2429 4445 fba9 0e53 3b44 a331";
const LONG = "team-research-assistant-for-the-quarterly-planning";

const shots = process.env.AXE_LAB_SHOTS;
async function shot(page: Page, name: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

async function setup(page: Page, scheme: "dark" | "light", long: boolean) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await page.evaluate(
    ({ theme, FP, LONG, long }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { api } = (window as any).lab;
      const now = Math.floor(Date.now() / 1000);
      const logins = [
        { method: "device", label: "web sign-in" },
        { method: "api_key", label: "API key" },
      ];
      const rt = (harness: string, name: string, more: object = {}) => ({ name, harness, state: "ok", pending: false, healthy: true, never_logged_in: false, last_failure: null, logins, login_providers: [], quota: null, in_use: 0, until: null, ...more });
      const week = (utilization: number) => ({ meter: "window", quota: { window: "seven_day", utilization, resets_at: now + 180_000, status: "allowed", group: null } });
      api.setProfiles({
        profiles: [{ id: "local-1", name: "This Mac", server: { mode: "local", dir: "/Users/alex/axe/server", listen: "127.0.0.1:8790" }, node: { enabled: true, dir: "/Users/alex/axe/node", hasKey: false }, client: {} }],
        activation: { activeId: "local-1", phase: "ready", server: "running", node: "running" },
        app: { ...api.profiles.app, theme },
      });
      api.nodes = [
        { name: "office-mini", state: "active", connected: true },
        { name: "studio-linux", state: "active", connected: true },
        ...(long ? [{ name: "build-machine-in-the-back-room-of-the-office", state: "active", connected: false }] : []),
      ];
      api.runtimesExtra = { managed: true, can_set_display_name: true, key: { fingerprint: FP }, clis: { "claude-code": { state: "ready", error: null, version: "2.1.0" }, codex: { state: "ready", error: null, version: "0.64.0" } } };
      api.bots = ["cos", "ledger", "harbor", "atlas", "scout", LONG].map((name) => ({ name, agent: name === "atlas" || name === LONG ? "claude-2" : "claude-1", state: "active", archived: false, live_run: name === LONG ? 9 : null }));
      api.nodeRuntimes.set("office-mini", [
        rt("codex", "codex-1", { state: "needs_login", healthy: false, uses: ["backup of cos, ledger"], last_failure: { class: "auth_invalid", message: "The sign-in ran out", at: now - 7200 } }),
        rt("claude-code", "claude-1", { ...week(0.41), in_use: 2, uses: ["primary of cos, ledger, harbor, scout, quill", "tasks"], model_limits: [{ model: "Opus", utilization: 0.72, resets_at: now + 90_000, held: false }] }),
        rt("pi", "pi-1", { meter: "spend", spend_7d: 1.84 }),
        ...(long ? Array.from({ length: 9 }, (_, i) => rt("codex", `codex-${i + 2}`, { ...week(i / 9), display_name: `Shared account of the research and planning team, number ${i + 2}` })) : []),
      ]);
      api.nodeRuntimes.set("studio-linux", [
        rt("claude-code", "claude-2", { state: "limited", healthy: false, until: now + 3 * 86_400, quota: { window: "seven_day", utilization: 1, resets_at: now + 3 * 86_400, status: "rejected", group: null }, uses: [`primary of ${long ? `atlas, ${LONG}` : "atlas"}`], ...(long ? { display_name: "The second Claude account that everybody shares at the studio" } : {}) }),
        rt("claude-code", "claude-3", week(0.12)),
        rt("antigravity", "antigravity-1", { ...week(0.08), uses: ["primary of mason"] }),
      ]);
      if (long) api.nodeRuntimes.set("build-machine-in-the-back-room-of-the-office", [rt("codex", "codex-1")]);
      // The login's runtime, as the mock's own node has it.
      api.runtimes = [rt("codex", "codex-1", { state: "needs_login", healthy: false })];
      api.emit({ type: "topics_changed", seq: 1, topics: ["bots", "node", "runtimes"] });
    },
    { theme: scheme, FP, LONG, long },
  );
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByTestId("settings").getByRole("button", { name: "Runtimes", exact: true }).click();
  await expect(page.locator('[data-runtime="codex-1"]').first()).toBeVisible();
}

/** Nothing sticks out sideways, and each row's button and menu are inside the pane. */
async function fits(page: Page) {
  const out = await page.getByTestId("runtimes").evaluate((pane) => {
    const box = pane.getBoundingClientRect();
    const wide = [...pane.querySelectorAll<HTMLElement>("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "hidden" && getComputedStyle(e).display !== "inline" && !(e instanceof SVGElement));
    const off = [...pane.querySelectorAll("button, input")].filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width > 0 && (b.right > box.right + 1 || b.left < box.left - 1);
    });
    return [...wide, ...off].map((e) => `${e.tagName}.${e.className} ${e.textContent?.slice(0, 40)}`);
  });
  expect(out).toEqual([]);
}

for (const scheme of ["dark", "light"] as const)
  for (const [size, width, height] of [
    ["usual", 1160, 830],
    ["smallest", 560, 480],
  ] as const) {
    test(`${scheme}, ${size} window: the list and a runtime's pages`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const long = size === "smallest";
      await setup(page, scheme, long);
      const name = (page_: string) => `${page_}-${size}-${scheme}`;
      const pane = page.getByTestId("runtimes");
      if (!long) {
        const rail = page.getByRole("navigation", { name: "Settings sections" });
        expect(await rail.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(0);
      }
      await fits(page);
      await shot(page, name("list"));
      await pane.getByRole("button", { name: "Actions for Claude 1", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "Remove…" })).toBeInViewport({ ratio: 1 });
      await shot(page, name("menu"));
      await page.keyboard.press("Escape");

      await pane.getByRole("button", { name: /^Claude 1/ }).click();
      await expect(pane.getByRole("heading", { level: 2 })).toHaveText("Claude 1");
      await fits(page);
      await shot(page, name("detail"));
      await pane.getByRole("button", { name: "Runtimes" }).click();

      await pane.getByRole("button", { name: /^Switch \d bots?…$/ }).click();
      await fits(page);
      await shot(page, name("switch"));
      await pane.getByRole("button", { name: "Runtimes" }).click();

      await pane.getByRole("button", { name: "Log in Codex 1" }).click();
      await expect(pane.getByTestId("device-code")).toBeVisible();
      await fits(page);
      await shot(page, name("login"));
      await pane.getByRole("button", { name: "Use an API key instead" }).click();
      await expect(pane.getByLabel("API key")).toBeVisible();
      await fits(page);
      await shot(page, name("key"));
      await pane.getByRole("button", { name: "Runtimes" }).click();

      await pane.getByRole("button", { name: "+ Add runtime" }).click();
      await fits(page);
      await shot(page, name("add"));
      await pane.getByRole("button", { name: "Runtimes" }).click();

      await pane.getByRole("button", { name: "Actions for Claude 1", exact: true }).click();
      await page.getByRole("menuitem", { name: "Remove…" }).click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      await shot(page, name("remove"));
      await page.getByRole("button", { name: "Cancel" }).click();

      await page.evaluate(() => (window as unknown as { lab: { api: { setConn(c: unknown): void } } }).lab.api.setConn({ status: "offline" }));
      await expect(pane.getByTestId("runtimes-offline")).toBeVisible();
      await expect(pane.getByRole("button", { name: "Log in Codex 1" })).toBeDisabled();
      await shot(page, name("offline"));
    });
  }
