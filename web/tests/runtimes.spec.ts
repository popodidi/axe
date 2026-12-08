import { test, expect, type Page, type Route } from "@playwright/test";
import { mockDesk } from "./fixtures";

// The Runtimes view (task 2993): the node's runtimes with state and last
// error, and their management as portal writes: Add, Log in through the web
// (`"via": "web"`: a sealed form link whose reply is pasted back, or a
// device link and code), Retry and Remove. Synthetic fixtures only.
const FORM = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const PAGE = "https://popodidi.github.io/sealed-form/";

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

async function mockRuntimes(page: Page) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const list: Rt[] = [
    { name: "claude-1", harness: "claude-code", state: "ok", healthy: true, in_use: 1, meter: "window", logins: claudeLogins },
    {
      name: "claude-2",
      harness: "claude-code",
      state: "degraded",
      healthy: false,
      until: Math.floor(Date.now() / 1000) + 600,
      last_failure: { class: "overloaded", at: Math.floor(Date.now() / 1000) - 60 },
      in_use: 0,
      logins: claudeLogins,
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
    const path = new URL(req.url()).pathname;
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (req.method() === "GET" && path === "/api/runtimes")
      return reply(route, { managed: true, stale: false, report_age_seconds: 3, runtimes: list, not_installed: [], key: { fingerprint: "SHA256:ab12cd34" } });
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    calls.push({ method: req.method(), path, body });
    if (path === "/api/runtimes") {
      list.push({ name: "codex-2", harness: "codex", state: "needs_login", pending: true, never_logged_in: true, in_use: 0, logins: codexLogins });
      return reply(route, { runtime: "codex-2", primary_of: null }, 201);
    }
    const m = path.match(/^\/api\/runtimes\/([^/]+)(?:\/(\w+))?$/);
    if (m && m[2] === "login" && body.method === "api_key")
      return reply(route, {
        runtime: m[1],
        via: "web",
        text: `Sealed form ready for runtime ${m[1]}: open the sealed form.`,
        form: { form: FORM, link: `${PAGE}#f=spec.sig`, purpose: `Log in runtime ${m[1]} (codex) with a API key`, fingerprint: "SHA256:ab12cd34", state: "open" },
        device: null,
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
      const rt = list.find((r) => r.name === "codex-1")!;
      Object.assign(rt, { state: "ok", healthy: true, pending: false, never_logged_in: false });
      return reply(route, { form: FORM, state: "delivered", error: null });
    }
    if (m && m[2] === "retry") return reply(route, { runtime: m[1], note: `runtime ${m[1]} retried`, woken: [12] });
    if (m && req.method() === "DELETE") {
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
    await page.getByRole("button", { name: "Runtimes", exact: true }).click();
    await expect(page).toHaveURL(/\/runtimes(\/|\?|$)/);
    await expect(page.getByRole("heading", { name: "Runtimes", level: 1 })).toBeVisible();
    await expect(page.getByText("SHA256:ab12cd34")).toBeVisible();
    const table = page.getByRole("region", { name: "Runtimes", exact: true });
    const row = (name: string) => table.getByRole("row").filter({ hasText: name });
    await expect(table.getByRole("row")).toHaveCount(4);
    await expect(row("Claude 1")).toContainText("working");
    await expect(row("Claude 2")).toContainText(/failing until/);
    await expect(row("Claude 2")).toContainText("overloaded");
    await expect(row("Codex 1")).toContainText("waiting for its first login");
    await expect(row("Claude 1").getByRole("button", { name: "Re-login" })).toBeVisible();
    await expect(row("Claude 1").getByRole("button", { name: "Retry" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`runtimes-${theme}-${width}.png`), fullPage: true });

    // Add Codex.
    await page.getByRole("button", { name: "Add Codex" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Added codex-2" })).toBeVisible();
    await expect(row("Codex 2")).toBeVisible();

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
    await expect(page.getByRole("status").filter({ hasText: "Sent to the node (delivered)" })).toBeVisible();
    await expect(row("Codex 1")).toContainText("working");

    // A device login: the link and the code, no form.
    await row("Codex 1").getByRole("button", { name: "Re-login" }).click();
    await page.getByRole("region", { name: "Log in codex-1" }).getByRole("button", { name: "Device code" }).click();
    const device = page.getByRole("region", { name: "Log in codex-1" });
    await expect(device.getByRole("link", { name: "https://auth.openai.com/codex/device" })).toBeVisible();
    await expect(device).toContainText("WXYZ-12AB3");
    await device.getByRole("button", { name: "Close" }).click();

    // Retry, then Remove (confirmed).
    await row("Claude 2").getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("status").filter({ hasText: "runtime claude-2 retried; woke 1 held task(s)." })).toBeVisible();
    await row("Codex 2").getByRole("button", { name: "Remove…" }).click();
    await row("Codex 2").getByRole("button", { name: "Keep" }).click();
    await row("Codex 2").getByRole("button", { name: "Remove…" }).click();
    await row("Codex 2").getByRole("button", { name: "Remove Codex 2" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Removed codex-2." })).toBeVisible();
    await expect(row("Codex 2")).toHaveCount(0);

    expect(calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`)).toEqual([
      'POST /api/runtimes {"harness":"codex"}',
      'POST /api/runtimes/codex-1/login {"method":"api_key","via":"web"}',
      `POST /api/forms/${FORM}/submit {"sealed":"sealed.v1.${FORM}.QUJDRA"}`,
      'POST /api/runtimes/codex-1/login {"method":"device","via":"web"}',
      "POST /api/runtimes/claude-2/retry {}",
      "DELETE /api/runtimes/codex-2 {}",
    ]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}
