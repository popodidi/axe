import { test, expect, type Page, type Route } from "@playwright/test";
import { choose, mockDesk, notice } from "./fixtures";
import { openView } from "./nav";

// The Runtimes section of Settings (task 2993; its own view until task
// 3031): the node's runtimes with state and last
// error, and their management as portal writes: Add, Log in through the web
// (`"via": "web"`: a sealed form link whose reply is pasted back, or a
// device link and code), Retry and Remove. Synthetic fixtures only.
const FORM = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const PAGE = "https://popodidi.github.io/axe/form/";

type Rt = Record<string, unknown>;
const claudeLogins = [
  { method: "device", label: "web sign-in" },
  { method: "token", label: "setup-token token" },
  { method: "api_key", label: "API key" },
];
const codexLogins = [
  { method: "device", label: "device code" },
  { method: "api_key", label: "API key" },
];
// The server's harness rows (`harness.rs`) and provider rows (`provider.rs`).
const HARNESSES = [
  { harness: "claude-code", display: "Claude" },
  { harness: "codex", display: "Codex" },
  { harness: "antigravity", display: "Antigravity" },
  { harness: "opencode", display: "OpenCode" },
  { harness: "pi", display: "Pi" },
];
const tableProviders = [
  { id: "deepseek", label: "DeepSeek", custom: false, console: "platform.deepseek.com/api_keys" },
  { id: "openrouter", label: "OpenRouter", custom: false, console: "openrouter.ai/keys" },
  { id: "openai", label: "OpenAI", custom: false, console: "platform.openai.com/api-keys" },
  { id: "anthropic", label: "Anthropic", custom: false, console: "console.anthropic.com" },
  { id: "google", label: "Google Gemini", custom: false, console: "aistudio.google.com/apikey" },
  { id: "other", label: "Other", custom: true, console: "" },
];
const claudeProviders = [tableProviders[1], tableProviders[0], tableProviders[5]];
const agyLogins = [{ method: "device", label: "Google sign-in" }];
/** A new runtime of each harness, as the node reports it once added. */
const added = (name: string, harness: string): Rt => ({
  name,
  harness,
  state: "needs_login",
  pending: true,
  never_logged_in: true,
  in_use: 0,
  logins: harness === "codex" ? codexLogins : harness === "antigravity" ? agyLogins : harness === "claude-code" ? claudeLogins : [],
  login_providers: harness === "opencode" || harness === "pi" ? tableProviders : harness === "claude-code" ? claudeProviders : [],
});

async function mockRuntimes(page: Page) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const list: Rt[] = [
    { name: "claude-1", harness: "claude-code", state: "ok", healthy: true, in_use: 1, meter: "window", quota: { window: "seven_day", utilization: 0.47, resets_at: Math.floor(Date.now() / 1000) + 86400 }, logins: claudeLogins, login_providers: claudeProviders },
    {
      name: "claude-2",
      harness: "claude-code",
      state: "degraded",
      healthy: false,
      until: Math.floor(Date.now() / 1000) + 600,
      last_failure: { class: "overloaded", at: Math.floor(Date.now() / 1000) - 60 },
      in_use: 0,
      logins: claudeLogins,
      login_providers: claudeProviders,
    },
    { name: "codex-1", harness: "codex", state: "needs_login", pending: true, never_logged_in: true, in_use: 0, logins: codexLogins },
  ];
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  await page.route(/http:\/\/axe\.test\/api\/(runtimes|forms)(\/.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (req.method() === "GET" && path === "/api/runtimes")
      return reply(route, { managed: true, stale: false, report_age_seconds: 3, runtimes: list, not_installed: ["pi"], harnesses: HARNESSES, key: { fingerprint: "SHA256:ab12cd34" } });
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    calls.push({ method: req.method(), path: path + url.search, body });
    if (path === "/api/runtimes") {
      const harness = body.harness as string;
      const prefix = harness === "claude-code" ? "claude" : harness;
      const name = `${prefix}-${list.filter((r) => r.harness === harness).length + 1}`;
      list.push(added(name, harness));
      return reply(route, { runtime: name, primary_of: null }, 201);
    }
    const m = path.match(/^\/api\/runtimes\/([^/]+)(?:\/(\w+))?$/);
    if (m && m[2] === "login" && body.method === "api_key")
      return reply(route, {
        runtime: m[1],
        via: "web",
        text: `Sealed form ready for runtime ${m[1]}: open the sealed form.`,
        form: { form: FORM, link: `${PAGE}#f=spec.sig`, purpose: `Log in runtime ${m[1]} with a API key`, fingerprint: "SHA256:ab12cd34", state: "open" },
        device: null,
      });
    if (m && m[2] === "login" && m[1].startsWith("antigravity"))
      return reply(route, {
        runtime: m[1],
        via: "web",
        text: "Log in runtime …",
        form: { form: FORM, link: `${PAGE}#f=code.sig`, purpose: `Log in runtime ${m[1]} with a code`, fingerprint: "SHA256:ab12cd34", state: "open" },
        device: { url: "https://accounts.google.com/o/oauth2/auth?client_id=agy", code: null, output: "…" },
      });
    if (m && m[2] === "login" && body.method === "device")
      return reply(route, {
        runtime: m[1],
        via: "web",
        text: "Log in runtime …",
        form: null,
        device: { url: "https://auth.openai.com/codex/device", code: "WXYZ-12AB3", output: "…" },
      });
    if (path === `/api/forms/${FORM}/submit`) {
      // The runtime whose login started last turns ok.
      const last = [...calls].reverse().find((c) => c.path.endsWith("/login"))!;
      const rt = list.find((r) => r.name === last.path.split("/")[3])!;
      const provider = (last.body as { provider?: string }).provider;
      Object.assign(rt, { state: "ok", healthy: true, pending: false, never_logged_in: false });
      if (provider) rt.providers = [{ id: provider, state: "ok" }];
      return reply(route, { form: FORM, state: "delivered", error: null });
    }
    if (m && m[2] === "retry") return reply(route, { runtime: m[1], note: `runtime ${m[1]} retried`, woken: [12] });
    if (m && req.method() === "DELETE") {
      // `?pending=1` (an add's Cancel) removes only a runtime still waiting
      // for its first login, as the node does.
      if (url.searchParams.has("pending") && !list.find((r) => r.name === m[1])?.pending)
        return reply(route, { error: `runtime ${m[1]} is not waiting for its first login; it was kept` }, 400);
      list.splice(list.findIndex((r) => r.name === m[1]), 1);
      return reply(route, { runtime: m[1], note: "" });
    }
    return reply(route, { error: "unexpected" }, 500);
  });
  return calls;
}

for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`runtimes view ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page);
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    await expect(page).toHaveURL(/\/settings(\/|\?|$)/);
    await expect(page.getByRole("heading", { name: "Runtimes", level: 2 })).toBeVisible();
    await expect(page.getByText("SHA256:ab12cd34")).toBeVisible();
    const table = page.getByRole("region", { name: "Runtimes", exact: true });
    const row = (name: string) => table.getByRole("row").filter({ hasText: name });
    await expect(table.getByRole("row")).toHaveCount(4);
    await expect(row("Claude 1")).toContainText("working");
    // Its usage quota where the harness reports one (task 3127), drawn as
    // the Goals page's budget bar with its window and reset (task 3153).
    await expect(table.getByRole("columnheader", { name: "Quota" })).toBeVisible();
    await expect(row("Claude 1")).toContainText(/Week 47% used\s*resets in (23h 59m|1d) · /);
    await expect(row("Claude 1").getByRole("meter", { name: "Claude 1 quota, Week" })).toHaveAttribute("aria-valuenow", "47");
    await expect(row("Claude 2").getByRole("meter")).toHaveCount(0);
    await expect(row("Claude 2")).toContainText(/failing until/);
    await expect(row("Claude 2")).toContainText("overloaded");
    await expect(row("Codex 1")).toContainText("waiting for its first login");
    await expect(row("Claude 1").getByRole("button", { name: "Re-login" })).toBeVisible();
    await expect(row("Claude 1").getByRole("button", { name: "Retry" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`runtimes-${theme}-${width}.png`), fullPage: true });

    // Add Codex: its login opens once the node reports it.
    const adder = page.getByRole("group", { name: "Add runtime" });
    await choose(adder.getByLabel("Tool to add"), "codex");
    await adder.getByRole("button", { name: "Add Codex" }).click();
    await expect(notice(page, "Added codex-2")).toBeVisible();
    await expect(row("Codex 2")).toBeVisible();
    const fresh = page.getByRole("region", { name: "Log in codex-2" });
    await expect(fresh.getByRole("button", { name: "Device code" })).toBeVisible();
    // Aborting the add leaves no runtime behind (task 3017).
    await expect(fresh).toContainText("Codex 2 is added once this login passes. Cancel removes it.");
    await fresh.getByRole("button", { name: "Cancel" }).click();
    await expect(fresh).toHaveCount(0);
    await expect(notice(page, "Cancelled: Codex 2 was not added.")).toBeVisible();
    await expect(row("Codex 2")).toHaveCount(0);

    // Its form opened, then Cancel: the same.
    await adder.getByRole("button", { name: "Add Codex" }).click();
    const again = page.getByRole("region", { name: "Log in codex-2" });
    await again.getByRole("button", { name: "Paste API key" }).click();
    await expect(again.getByRole("link", { name: "sealed form" })).toBeVisible();
    await again.getByRole("button", { name: "Cancel" }).click();
    await expect(row("Codex 2")).toHaveCount(0);

    // Log in Codex 1 with an API key through the sealed form.
    await row("Codex 1").getByRole("button", { name: "Log in" }).click();
    const panel = page.getByRole("region", { name: "Log in codex-1" });
    await panel.getByRole("button", { name: "Paste API key" }).click();
    await expect(panel.getByRole("link", { name: "sealed form" })).toHaveAttribute("href", `${PAGE}#f=spec.sig`);
    await panel.screenshot({ path: info.outputPath(`runtimes-login-${theme}-${width}.png`) });
    const reply = panel.getByLabel("Sealed reply");
    await reply.fill("sk-not-sealed");
    await panel.getByRole("button", { name: "Send to node" }).click();
    await expect(panel.getByRole("alert")).toContainText("Paste the whole reply");
    await reply.fill(`sealed.v1.${FORM}.QUJDRA`);
    await panel.getByRole("button", { name: "Send to node" }).click();
    await expect(panel).toHaveCount(0);
    await expect(notice(page, "Sent to the node (delivered)")).toBeVisible();
    await expect(row("Codex 1")).toContainText("working");

    // A device login: the link and the code, no form.
    await row("Codex 1").getByRole("button", { name: "Re-login" }).click();
    await page.getByRole("region", { name: "Log in codex-1" }).getByRole("button", { name: "Device code" }).click();
    const device = page.getByRole("region", { name: "Log in codex-1" });
    await expect(device.getByRole("link", { name: "https://auth.openai.com/codex/device" })).toBeVisible();
    await expect(device).toContainText("WXYZ-12AB3");
    // Logged in: Close, not Cancel.
    await expect(device.getByRole("button", { name: "Cancel" })).toHaveCount(0);
    await device.getByRole("button", { name: "Close" }).click();

    // Retry, then Remove (confirmed).
    await row("Claude 2").getByRole("button", { name: "Retry" }).click();
    await expect(notice(page, "runtime claude-2 retried; woke 1 held task(s).")).toBeVisible();
    // Remove… asks in an AlertDialog; the row's cell never changes width.
    // (A handle: the page behind a modal is aria-hidden to role queries.)
    const removeButton = row("Claude 2").getByRole("button", { name: "Remove…" });
    const cell = (await removeButton.locator("xpath=ancestor::td").elementHandle())!;
    const cellWidth = (await cell.boundingBox())!.width;
    await removeButton.click();
    const confirm = page.getByRole("alertdialog", { name: "Remove Claude 2?" });
    await expect(confirm).toBeVisible();
    expect((await cell.boundingBox())!.width).toBe(cellWidth);
    await confirm.getByRole("button", { name: "Keep" }).click();
    await expect(confirm).toBeHidden();
    await expect(removeButton).toBeFocused();
    await removeButton.click();
    await confirm.getByRole("button", { name: "Remove Claude 2" }).click();
    await expect(notice(page, "Removed claude-2.")).toBeVisible();
    await expect(row("Claude 2")).toHaveCount(0);

    expect(calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`)).toEqual([
      'POST /api/runtimes {"harness":"codex"}',
      "DELETE /api/runtimes/codex-2?pending=1 {}",
      'POST /api/runtimes {"harness":"codex"}',
      'POST /api/runtimes/codex-2/login {"method":"api_key","via":"web"}',
      "DELETE /api/runtimes/codex-2?pending=1 {}",
      'POST /api/runtimes/codex-1/login {"method":"api_key","via":"web"}',
      `POST /api/forms/${FORM}/submit {"sealed":"sealed.v1.${FORM}.QUJDRA"}`,
      'POST /api/runtimes/codex-1/login {"method":"device","via":"web"}',
      "POST /api/runtimes/claude-2/retry {}",
      "DELETE /api/runtimes/claude-2 {}",
    ]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

// Every harness the server lists is in the add control (task 3015), and a
// per-provider harness (OpenCode) adds and logs in with a provider's key;
// Antigravity signs in with Google; Claude offers other providers.
for (const width of [1440, 390]) {
  test(`runtimes add every harness ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await mockDesk(page);
    const calls = await mockRuntimes(page);
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const table = page.getByRole("region", { name: "Runtimes", exact: true });
    const row = (name: string) => table.getByRole("row").filter({ hasText: name });
    const adder = page.getByRole("group", { name: "Add runtime" });
    const picker = adder.getByLabel("Tool to add");
    await picker.click();
    const options = page.locator('[role="listbox"] [role="option"]');
    await expect(options).toHaveText(["Claude", "Codex", "Antigravity", "OpenCode", "Pi (installs the CLI)"]);
    await page.screenshot({ path: info.outputPath(`runtimes-add-${width}.png`), fullPage: true, animations: "disabled" });
    await page.keyboard.press("Escape");

    // OpenCode: add, then its login is a provider pick, then that key's form.
    await choose(picker, "opencode");
    await adder.getByRole("button", { name: "Add OpenCode" }).click();
    await expect(row("Opencode 1")).toContainText("waiting for its first login");
    const panel = page.getByRole("region", { name: "Log in opencode-1" });
    const providers = panel.getByRole("group", { name: "Provider" });
    await expect(providers.getByRole("button")).toHaveText(["DeepSeek", "OpenRouter", "OpenAI", "Anthropic", "Google Gemini", "Other…"]);
    await expect(panel.getByRole("group", { name: "Login method" })).toHaveCount(0);
    await panel.screenshot({ path: info.outputPath(`runtimes-provider-${width}.png`) });
    await providers.getByRole("button", { name: "OpenRouter" }).click();
    await expect(panel).toContainText("Paste your OpenRouter API key in the form.");
    await expect(panel.getByRole("link", { name: "openrouter.ai/keys" })).toHaveAttribute("href", "https://openrouter.ai/keys");
    await panel.getByLabel("Sealed reply").fill(`sealed.v1.${FORM}.QUJDRA`);
    await panel.getByRole("button", { name: "Send to node" }).click();
    await expect(row("Opencode 1")).toContainText("working");
    // Working: one more provider.
    await row("Opencode 1").getByRole("button", { name: "Add provider" }).click();
    await expect(page.getByRole("region", { name: "Log in opencode-1" }).getByRole("group", { name: "Provider" })).toBeVisible();
    await page.getByRole("region", { name: "Log in opencode-1" }).getByRole("button", { name: "Close" }).click();

    // Antigravity: the Google sign-in link, then the code in the form.
    await choose(picker, "antigravity");
    await adder.getByRole("button", { name: "Add Antigravity" }).click();
    const agy = page.getByRole("region", { name: "Log in antigravity-1" });
    await agy.getByRole("button", { name: "Google sign-in" }).click();
    await expect(agy.getByRole("link", { name: /accounts\.google\.com/ })).toBeVisible();
    await expect(agy).toContainText("Then paste the code the page shows");
    await agy.getByRole("button", { name: "Cancel" }).click();
    await expect(row("Antigravity 1")).toHaveCount(0);

    // Pi: its CLI is missing, so Add says it installs it.
    await choose(picker, "pi");
    await expect(adder.getByLabel("Tool to add")).toContainText("Pi (installs the CLI)");
    await expect(adder.getByRole("button", { name: "Add Pi" })).toBeVisible();

    // Claude: its own methods, and other providers one step away.
    await row("Claude 1").getByRole("button", { name: "Re-login" }).click();
    const claude = page.getByRole("region", { name: "Log in claude-1" });
    await expect(claude.getByRole("group", { name: "Provider" })).toHaveCount(0);
    await claude.getByRole("button", { name: "Other provider…" }).click();
    await expect(claude.getByRole("group", { name: "Provider" }).getByRole("button")).toHaveText(["OpenRouter", "DeepSeek", "Other…"]);
    await claude.getByRole("button", { name: "Other…" }).click();
    await expect(claude).toContainText("Give the server's base URL and its API key in the form.");

    expect(calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`)).toEqual([
      'POST /api/runtimes {"harness":"opencode"}',
      'POST /api/runtimes/opencode-1/login {"method":"api_key","provider":"openrouter","via":"web"}',
      `POST /api/forms/${FORM}/submit {"sealed":"sealed.v1.${FORM}.QUJDRA"}`,
      'POST /api/runtimes {"harness":"antigravity"}',
      'POST /api/runtimes/antigravity-1/login {"method":"device","via":"web"}',
      "DELETE /api/runtimes/antigravity-1?pending=1 {}",
      'POST /api/runtimes/claude-1/login {"method":"api_key","provider":"other","via":"web"}',
    ]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

// An add abandoned by leaving the view (another page, or the New Bot
// dialog closed) cancels it too: no runtime left waiting (task 3017).
test("runtimes add abandoned by leaving the view", async ({ page }) => {
  await mockDesk(page);
  const calls = await mockRuntimes(page);
  await page.goto("/?server=http://axe.test");
  await openView(page, "Settings");
  const adder = page.getByRole("group", { name: "Add runtime" });
  await choose(adder.getByLabel("Tool to add"), "codex");
  await adder.getByRole("button", { name: "Add Codex" }).click();
  await expect(page.getByRole("region", { name: "Log in codex-2" })).toBeVisible();
  await openView(page, "Tasks");
  await expect(page.getByRole("region", { name: "Log in codex-2" })).toHaveCount(0);
  await expect
    .poll(() => calls.map((c) => `${c.method} ${c.path}`))
    .toEqual(["POST /api/runtimes", "DELETE /api/runtimes/codex-2?pending=1"]);
});
