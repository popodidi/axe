import { test, expect, type Page, type Route } from "@playwright/test";
import { scriptedFeed } from "./feed";
import { mockDesk, notice } from "./fixtures";
import { openView } from "./nav";
import { expectBusy, expectSettled, holdWrites } from "./pending";
import { openSpec, seal, tokenFrom } from "@axe/sealed-form";
import { testNode } from "./sealed-node";

// The Runtimes section of Settings (task 2993; its own view until task
// 3031): the node's runtimes with state and last
// error, and their management as portal writes: Add (a dialog since task
// 3495: pick the tool, then sign in), Log in through the web
// (`"via": "web"`: a sealed form link whose reply is pasted back, or a
// device link and code), Retry and Remove. A table on desktop, cards on a
// phone. Synthetic fixtures only.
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

async function mockRuntimes(
  page: Page,
  opts: {
    displayNames?: boolean;
    failAdds?: number;
    /** An add installs its tool's CLI first (task 4271): the new runtime
     * reports `installing` for this many reads, then `needs_login`, or
     * `not_installed` with `installError`. */
    installReads?: number;
    installError?: string;
    /** How long a login start takes on the node. */
    loginDelayMs?: number;
    /** Login starts the server answers with an error while the node
     * starts them anyway (its answer came too late). */
    lateLogins?: number;
    /** The sealed form link a login answers with (task 4269); default a fake one. */
    link?: (body: { provider?: string }) => string;
    /** The node key fingerprint the login's form carries. */
    fingerprint?: string;
  } = {},
) {
  let failAdds = opts.failAdds ?? 0;
  let lateLogins = opts.lateLogins ?? 0;
  let installReads = 0;
  const installing: Rt[] = [];
  const calls: { method: string; path: string; body: unknown }[] = [];
  const list: Rt[] = [
    { name: "claude-1", harness: "claude-code", state: "ok", healthy: true, in_use: 1, meter: "window", quota: { window: "seven_day", utilization: 0.47, resets_at: Math.floor(Date.now() / 1000) + 86400 }, model_limits: [{ model: "Fable", utilization: 1, resets_at: Math.floor(Date.now() / 1000) + 172800, held: true }], logins: claudeLogins, login_providers: claudeProviders },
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
    if (req.method() === "GET" && path === "/api/runtimes") {
      // The install ends after its reads: ready to sign in, or failed.
      if (installing.length && ++installReads > (opts.installReads ?? 0))
        for (const rt of installing.splice(0))
          Object.assign(rt, opts.installError ? { state: "not_installed", install: opts.installError } : { state: "needs_login" });
      return reply(route, { managed: true, can_set_display_name: opts.displayNames, stale: false, report_age_seconds: 3, runtimes: list, not_installed: ["pi"], harnesses: HARNESSES, key: { fingerprint: "SHA256:ab12cd34" } });
    }
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    calls.push({ method: req.method(), path: path + url.search, body });
    if (path === "/api/runtimes" && failAdds > 0) {
      failAdds -= 1;
      return reply(route, { error: "no node is online to add it" }, 503);
    }
    if (path === "/api/runtimes") {
      const harness = body.harness as string;
      const prefix = harness === "claude-code" ? "claude" : harness;
      const name = `${prefix}-${list.filter((r) => r.harness === harness).length + 1}`;
      const rt = added(name, harness);
      if (opts.installReads !== undefined) {
        rt.state = "installing";
        installing.push(rt);
        installReads = 0;
      }
      list.push(rt);
      return reply(route, { runtime: name, primary_of: null }, 201);
    }
    const m = path.match(/^\/api\/runtimes\/([^/]+)(?:\/(\w+))?$/);
    if (m && m[2] === "name" && opts.displayNames) {
      const rt = list.find((r) => r.name === m[1])!;
      rt.display_name = body.display_name || undefined;
      return reply(route, { runtime: rt.name, display_name: rt.display_name ?? null });
    }
    if (m && m[2] === "login" && opts.loginDelayMs) await new Promise((r) => setTimeout(r, opts.loginDelayMs));
    if (m && m[2] === "login" && lateLogins > 0) {
      lateLogins -= 1;
      return reply(route, { error: "the node did not answer in time" }, 504);
    }
    if (m && m[2] === "login" && body.method === "api_key")
      return reply(route, {
        runtime: m[1],
        via: "web",
        text: `Sealed form ready for runtime ${m[1]}: open the sealed form.`,
        form: {
          form: FORM,
          link: opts.link?.(body) ?? `${PAGE}#f=spec.sig`,
          purpose: `Log in runtime ${m[1]} with a API key`,
          fingerprint: opts.fingerprint ?? "SHA256:ab12cd34",
          state: "open",
        },
        device: null,
      });
    if (m && m[2] === "login" && m[1].startsWith("antigravity"))
      return reply(route, {
        runtime: m[1],
        via: "web",
        text: "Log in runtime …",
        form: {
          form: FORM,
          link: opts.link?.(body) ?? `${PAGE}#f=code.sig`,
          purpose: `Log in runtime ${m[1]} with a code`,
          fingerprint: opts.fingerprint ?? "SHA256:ab12cd34",
          state: "open",
        },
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

/** The section, its runtimes (table rows or phone cards, whichever shows)
 * and the Add runtime dialog. */
function settings(page: Page) {
  // CSS, not a role: while a dialog is open the page behind it is
  // aria-hidden, and its rows still update.
  const section = page.locator('section[aria-label="Runtimes"]');
  return {
    section,
    row: (name: string) => section.locator("[data-runtime]:visible").filter({ hasText: name }),
    rows: () => section.locator("[data-runtime]:visible"),
    addButton: section.getByRole("button", { name: "Add runtime" }),
    // The modal, not a toast (toasts are non-modal dialogs too).
    dialog: page.locator('[role="dialog"][data-axe-layer]'),
  };
}

/** Opens Add runtime, picks `tool` and adds it. */
async function addRuntime(page: Page, tool: string) {
  const { addButton, dialog } = settings(page);
  await addButton.click();
  await expect(dialog).toHaveAccessibleName("Add runtime");
  await dialog.getByRole("radio", { name: new RegExp(`^${tool}`) }).check();
  await dialog.getByRole("button", { name: `Add ${tool}` }).click();
}

/** The node reports its runtimes: the change it makes, and the read that follows. */
async function nodeReports(page: Page) {
  const feed = await scriptedFeed(page);
  return async () => {
    const read = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/runtimes");
    feed.change("runtimes");
    await read;
  };
}

for (const [theme, width] of [["light", 390], ["dark", 390], ["light", 1280], ["dark", 1280]] as const) {
  test(`runtime display names ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page, { displayNames: true });
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const { section, dialog } = settings(page);
    const rename = async (id: string, label: string) => {
      const row = section.locator(`[data-runtime="${id}"]:visible`);
      await row.getByRole("button", { name: "Edit name" }).click();
      if (label === "Claude someone@example.com") {
        await dialog.getByLabel("Display name").fill("x".repeat(81));
        await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
        await expect(dialog.getByText("Use at most 80 characters.")).toBeVisible();
      }
      await dialog.getByLabel("Display name").fill(label);
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog).toBeHidden();
      await expect(row).toContainText(label || "Claude 1");
      expect(calls.at(-1)).toEqual({ method: "POST", path: `/api/runtimes/${id}/name`, body: { display_name: label } });
    };
    await rename("claude-1", "Claude someone@example.com");
    await rename("claude-2", "Claude engineering.platform.release.notifications.shared.account@example.com");
    await expect(section.getByText("claude-1", { exact: true }).filter({ visible: true })).toBeVisible();
    expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await section.screenshot({ path: info.outputPath(`portal-${theme}-${width}.png`) });
    await rename("claude-1", "Team <b> & friends");
    await rename("claude-1", "");
  });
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
    await expect(page.getByRole("heading", { name: "Runtimes", level: 3 })).toBeVisible();
    await expect(page.getByText("SHA256:ab12cd34")).toBeVisible();
    const { section, row, rows, addButton, dialog } = settings(page);
    // One section: no second Runtimes heading or panel.
    await expect(page.getByRole("region", { name: "Runtimes scope" })).toHaveCount(0);
    await expect(section.getByRole("heading", { name: "Runtimes" })).toHaveCount(1);
    await expect(rows()).toHaveCount(3);
    await expect(section.getByRole("button", { name: "Edit name" })).toHaveCount(0);
    // A table on desktop, cards on a phone.
    await expect(section.getByRole("table")).toBeVisible({ visible: width > 760 });
    await expect(section.getByRole("list", { name: "Runtime cards" })).toBeVisible({ visible: width <= 760 });
    await expect(row("Claude 1")).toContainText("working");
    // Its usage quota where the harness reports one (task 3127), drawn as
    // the Goals page's budget bar with its window and reset (task 3153).
    if (width > 760) await expect(section.getByRole("columnheader", { name: "Quota" })).toBeVisible();
    await expect(row("Claude 1")).toContainText(/Week 47% used\s*resets in (23h 59m|1d) · /);
    await expect(row("Claude 1").getByRole("meter", { name: "Claude 1 quota, Week" })).toHaveAttribute("aria-valuenow", "47");
    await expect(row("Claude 2").getByRole("meter")).toHaveCount(0);
    await expect(row("Claude 2")).toContainText(/failing until/);
    await expect(row("Claude 2")).toContainText("overloaded");
    // The state is the shared state pill: broken in danger, working done.
    await expect(row("Claude 2").locator("[data-state]")).toHaveAttribute("data-state", "escalated");
    await expect(row("Claude 1").locator("[data-state]")).toHaveAttribute("data-state", "done");
    await expect(row("Codex 1")).toContainText("waiting for its first login");
    await expect(row("Claude 1").getByRole("button", { name: "Re-login" })).toBeVisible();
    await expect(row("Claude 1").getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(row("Claude 1")).toContainText(/Fable 100% used\s*out until/);
    await expect(row("Claude 1").getByRole("meter", { name: "Claude 1 quota, Fable" })).toHaveAttribute("aria-valuenow", "100");
    // No CLI hint or config key anywhere on the page (owner pref #5412).
    await expect(page.locator("main")).not.toContainText(/\[runtimes\]|\[agents|axe runtimes|axe node/);
    await section.screenshot({ path: info.outputPath(`runtimes-${theme}-${width}.png`) });

    // Add Codex: the dialog's second stage signs it in.
    await addRuntime(page, "Codex");
    await expect(dialog).toHaveAccessibleName("Sign in to Codex 2");
    await expect(row("Codex 2")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Device code" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Device code" })).toBeFocused();
    // Aborting the add leaves no runtime behind (task 3017).
    await expect(dialog).toContainText("Codex 2 is added once this sign-in passes. Cancel add removes it.");
    await page.screenshot({ path: info.outputPath(`runtimes-signin-${theme}-${width}.png`) });
    await dialog.getByRole("button", { name: "Cancel add" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(notice(page, "Cancelled: Codex 2 was not added.")).toBeVisible();
    await expect(row("Codex 2")).toHaveCount(0);
    // Focus returns to the button that opened the dialog.
    await expect(addButton).toBeFocused();

    // Its form opened, then Esc: the same.
    await addRuntime(page, "Codex");
    await dialog.getByRole("button", { name: "Paste API key" }).click();
    await expect(dialog.getByRole("link", { name: "sealed form" })).toBeVisible();
    await expect(dialog.getByLabel("Sealed reply")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(row("Codex 2")).toHaveCount(0);

    // Log in Codex 1 with an API key through the sealed form.
    await row("Codex 1").getByRole("button", { name: "Log in" }).click();
    await expect(dialog).toHaveAccessibleName("Sign in to Codex 1");
    await dialog.getByRole("button", { name: "Paste API key" }).click();
    await expect(dialog.getByRole("link", { name: "sealed form" })).toHaveAttribute("href", `${PAGE}#f=spec.sig`);
    const reply = dialog.getByLabel("Sealed reply");
    // Nothing pasted: nothing to send.
    await expect(dialog.getByRole("button", { name: "Send to node" })).toBeDisabled();
    await reply.fill("sk-not-sealed");
    await dialog.getByRole("button", { name: "Send to node" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Paste the whole reply");
    await expect(reply).toHaveAttribute("aria-invalid", "true");
    await expect(reply).toHaveAccessibleDescription(/Paste the whole reply/);
    await dialog.screenshot({ path: info.outputPath(`runtimes-login-${theme}-${width}.png`) });
    await reply.fill(`sealed.v1.${FORM}.QUJDRA`);
    await expect(reply).not.toHaveAttribute("aria-invalid", "true");
    await dialog.getByRole("button", { name: "Send to node" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(notice(page, "Sent to the node (delivered)")).toBeVisible();
    await expect(row("Codex 1")).toContainText("working");

    // A device login: the link and the code, no form.
    await row("Codex 1").getByRole("button", { name: "Re-login" }).click();
    await dialog.getByRole("button", { name: "Device code" }).click();
    await expect(dialog.getByRole("link", { name: "https://auth.openai.com/codex/device" })).toBeVisible();
    await expect(dialog).toContainText("WXYZ-12AB3");
    // Logged in: Done, not Cancel add.
    await expect(dialog.getByRole("button", { name: "Cancel add" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row("Codex 1").getByRole("button", { name: "Re-login" })).toBeFocused();

    // Retry, then Remove (confirmed).
    await row("Claude 2").getByRole("button", { name: "Retry" }).click();
    await expect(notice(page, "runtime claude-2 retried; woke 1 held task(s).")).toBeVisible();
    // Remove… asks in an AlertDialog; the row never changes width.
    // (A handle: the page behind a modal is aria-hidden to role queries.)
    const removeButton = row("Claude 2").getByRole("button", { name: "Remove…" });
    const cell = (await removeButton.locator("xpath=ancestor::*[@data-runtime][1]").elementHandle())!;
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
    // No runtime has an error now: no Last error column.
    await expect(section.getByRole("columnheader", { name: "Last error" })).toHaveCount(0);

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

// Sealing in the dialog (task 4269): where the page can seal, the login
// form's fields sit in the dialog and only a sealed reply is sent, which the
// node opens with its key. Three paths: Axe Desktop's pane bridge (works on
// plain http), WebCrypto on a secure context (the test server is loopback),
// and plain http without Desktop, which keeps the form link and paste box.
/** Makes the page a plain-http one: no secure context, no WebCrypto. */
const plainHttp = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(window, "isSecureContext", { value: false });
    Object.defineProperty(Crypto.prototype, "subtle", { get: () => undefined });
  });

const KEY_FIELD = { name: "secret", label: "API key", type: "secret" as const, required: true };
const URL_FIELD = { name: "base_url", label: "base URL", type: "text" as const, required: true };
const CODE_FIELD = { name: "secret", label: "code from the sign-in page", type: "secret" as const, required: true };

for (const theme of ["dark", "light"]) {
  test(`runtime sign-in seals in the page on a secure context ${theme}`, async ({ page }, info) => {
    const node = await testNode();
    const keyLink = await node.link(FORM, [KEY_FIELD], PAGE);
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page, { link: () => keyLink, fingerprint: node.fingerprint });
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const { row, dialog } = settings(page);
    await row("Codex 1").getByRole("button", { name: "Log in" }).click();
    await dialog.getByRole("button", { name: "Paste API key" }).click();
    const key = dialog.getByLabel("API key");
    await expect(key).toBeFocused();
    await expect(key).toHaveAttribute("type", "password");
    await expect(dialog).toContainText("encrypted in your browser to the node's key");
    await expect(dialog).toContainText(node.fingerprint);
    await expect(dialog.getByLabel("Sealed reply")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Send to node" })).toBeDisabled();
    await key.fill("sk-test-secret-1");
    await dialog.screenshot({ path: info.outputPath(`runtimes-seal-page-${theme}.png`) });
    await dialog.getByRole("button", { name: "Send to node" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(notice(page, "Sent to the node (delivered)")).toBeVisible();
    const submit = calls.find((c) => c.path === `/api/forms/${FORM}/submit`)!;
    const sealed = (submit.body as { sealed: string }).sealed;
    expect(sealed).toMatch(new RegExp(`^sealed\\.v1\\.${FORM}\\.`));
    expect(JSON.stringify(calls)).not.toContain("sk-test-secret-1");
    expect(await node.open(sealed, FORM)).toEqual({ secret: "sk-test-secret-1" });
  });

  test(`runtime sign-in seals through Axe Desktop on plain http ${theme}`, async ({ page }, info) => {
    const node = await testNode();
    const links = { custom: await node.link(FORM, [URL_FIELD, KEY_FIELD], PAGE), code: await node.link(FORM, [CODE_FIELD], PAGE) };
    // Axe Desktop's pane bridge, stood in by the same module in Node (the
    // real bridge is Desktop's `main/pane-seal.ts`, tested there).
    const asked: unknown[] = [];
    await page.exposeFunction("__desktopSeal", async (req: { link: string; form: string; values: Record<string, string> }) => {
      asked.push(req);
      const u = new URL(req.link);
      const opened = await openSpec(tokenFrom(u.hash, u.search)!);
      return { ok: true, sealed: await seal(opened.spec, opened.rawKey, req.values), fingerprint: opened.fingerprint };
    });
    await plainHttp(page);
    await page.addInitScript(() => {
      const w = window as unknown as { axeDesktop: unknown; __desktopSeal: (r: unknown) => Promise<unknown> };
      w.axeDesktop = { seal: (r: unknown) => w.__desktopSeal(r) };
    });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page, { link: (b) => (b?.provider ? links.custom : links.code), fingerprint: node.fingerprint });
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const { row, dialog } = settings(page);

    // OpenCode's Other provider: its base URL and key, sealed by Desktop.
    await addRuntime(page, "OpenCode");
    await dialog.getByRole("button", { name: "Other…" }).click();
    await expect(dialog).toContainText("Give the server's base URL and its API key below.");
    await expect(dialog).toContainText("Axe Desktop encrypts it to the node's key");
    await dialog.getByLabel("Base URL").fill("https://llm.example/v1");
    await expect(dialog.getByRole("button", { name: "Send to node" })).toBeDisabled();
    await dialog.getByLabel("API key").fill("sk-other-2");
    await dialog.screenshot({ path: info.outputPath(`runtimes-seal-desktop-${theme}.png`) });
    await dialog.getByLabel("API key").press("Enter");
    await expect(dialog).toHaveCount(0);
    expect(asked).toEqual([{ link: links.custom, form: FORM, values: { base_url: "https://llm.example/v1", secret: "sk-other-2" } }]);
    let sealed = (calls.findLast((c) => c.path === `/api/forms/${FORM}/submit`)!.body as { sealed: string }).sealed;
    expect(await node.open(sealed, FORM)).toEqual({ base_url: "https://llm.example/v1", secret: "sk-other-2" });

    // Antigravity: the sign-in link, then its code in the dialog.
    await addRuntime(page, "Antigravity");
    await dialog.getByRole("button", { name: "Google sign-in" }).click();
    await expect(dialog.getByRole("link", { name: /accounts\.google\.com/ })).toBeVisible();
    await expect(dialog).toContainText("Then paste the code the page shows below.");
    await dialog.getByLabel("Code from the sign-in page").fill("4/0-code");
    await dialog.getByRole("button", { name: "Send to node" }).click();
    await expect(dialog).toHaveCount(0);
    sealed = (calls.findLast((c) => c.path === `/api/forms/${FORM}/submit`)!.body as { sealed: string }).sealed;
    expect(await node.open(sealed, FORM)).toEqual({ secret: "4/0-code" });
    expect(JSON.stringify(calls)).not.toMatch(/sk-other-2|4\/0-code/);
    await expect(row("Antigravity 1")).toContainText("working");
  });

  test(`runtime sign-in on plain http without Desktop keeps the form page ${theme}`, async ({ page }, info) => {
    const node = await testNode();
    const keyLink = await node.link(FORM, [KEY_FIELD], PAGE);
    await plainHttp(page);
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page, { link: () => keyLink, fingerprint: node.fingerprint });
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const { row, dialog } = settings(page);
    await row("Codex 1").getByRole("button", { name: "Log in" }).click();
    await dialog.getByRole("button", { name: "Paste API key" }).click();
    await expect(dialog.getByRole("link", { name: "sealed form" })).toHaveAttribute("href", keyLink);
    await expect(dialog.getByLabel("Sealed reply")).toBeFocused();
    await expect(dialog.getByLabel("API key")).toHaveCount(0);
    await expect(dialog).toContainText("Put the secret in the sealed form");
    await dialog.screenshot({ path: info.outputPath(`runtimes-seal-form-${theme}.png`) });
    await dialog.getByLabel("Sealed reply").fill(`sealed.v1.${FORM}.QUJDRA`);
    await dialog.getByRole("button", { name: "Send to node" }).click();
    await expect(dialog).toHaveCount(0);
    expect(calls.findLast((c) => c.path === `/api/forms/${FORM}/submit`)!.body).toEqual({ sealed: `sealed.v1.${FORM}.QUJDRA` });
  });
}

// Where it seals inline, the owner may still choose the form page.
test("runtime sign-in can switch to the form page", async ({ page }) => {
  const node = await testNode();
  const keyLink = await node.link(FORM, [KEY_FIELD], PAGE);
  await mockDesk(page);
  await mockRuntimes(page, { link: () => keyLink, fingerprint: node.fingerprint });
  await page.goto("/?server=http://axe.test");
  await openView(page, "Settings");
  const { row, dialog } = settings(page);
  await row("Codex 1").getByRole("button", { name: "Log in" }).click();
  await dialog.getByRole("button", { name: "Paste API key" }).click();
  await expect(dialog.getByLabel("API key")).toBeVisible();
  await dialog.getByRole("button", { name: "Use the sealed form page instead" }).click();
  await expect(dialog.getByLabel("API key")).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "sealed form" })).toHaveAttribute("href", keyLink);
  await expect(dialog.getByLabel("Sealed reply")).toBeVisible();
});

// The dialog's first stage (task 3495): a tool is required, focus starts on
// the choices, a failed add stays open with the choice kept and an inline
// error, and Retry adds it.
for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`runtimes add dialog validates and retries ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page, { failAdds: 1 });
    await page.goto("/settings?server=http://axe.test");
    const { addButton, dialog, row } = settings(page);
    await addButton.click();
    await expect(dialog).toHaveAccessibleName("Add runtime");
    await expect(dialog.getByRole("radio").first()).toBeFocused();
    await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`runtimes-add-dialog-${theme}-${width}.png`), animations: "disabled" });
    // Arrow keys move through the tools (native radios).
    await page.keyboard.press("ArrowDown");
    await expect(dialog.getByRole("radio", { name: /^Codex/ })).toBeChecked();
    await dialog.getByRole("radio", { name: /^OpenCode/ }).check();
    await dialog.getByRole("button", { name: "Add OpenCode" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Could not add OpenCode");
    await expect(dialog.getByRole("radio", { name: /^OpenCode/ })).toBeChecked();
    await page.screenshot({ path: info.outputPath(`runtimes-add-error-${theme}-${width}.png`), animations: "disabled" });
    await dialog.getByRole("button", { name: "Retry add OpenCode" }).click();
    await expect(dialog).toHaveAccessibleName("Sign in to Opencode 1");
    await expect(row("Opencode 1")).toContainText("waiting for its first login");
    // Cancel at sign-in removes it; at the first stage nothing was written.
    await dialog.getByRole("button", { name: "Cancel add" }).click();
    await expect(row("Opencode 1")).toHaveCount(0);
    await addButton.click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(addButton).toBeFocused();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/runtimes",
      "POST /api/runtimes",
      "DELETE /api/runtimes/opencode-1?pending=1",
    ]);
  });
}

// Every harness the server lists is in the dialog (task 3015), and a
// per-provider harness (OpenCode) adds and logs in with a provider's key;
// Antigravity signs in with Google; Claude offers other providers.
for (const width of [1440, 390]) {
  test(`runtimes add every harness ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await mockDesk(page);
    const calls = await mockRuntimes(page);
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const { row, addButton, dialog } = settings(page);
    await addButton.click();
    await expect(dialog.getByRole("radiogroup", { name: "Tool" }).locator("label")).toHaveText([
      /^Claude\s*CLI ready$/,
      /^Codex\s*CLI ready$/,
      /^Antigravity\s*CLI ready$/,
      /^OpenCode\s*CLI ready$/,
      /^Pi\s*Installs its CLI first$/,
    ]);
    await page.screenshot({ path: info.outputPath(`runtimes-add-${width}.png`), fullPage: true, animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // OpenCode: add, then its login is a provider pick, then that key's form.
    await addRuntime(page, "OpenCode");
    await expect(row("Opencode 1")).toContainText("waiting for its first login");
    const providers = dialog.getByRole("group", { name: "Provider" });
    await expect(providers.getByRole("button")).toHaveText(["DeepSeek", "OpenRouter", "OpenAI", "Anthropic", "Google Gemini", "Other…"]);
    await expect(dialog.getByRole("group", { name: "Login method" })).toHaveCount(0);
    await dialog.screenshot({ path: info.outputPath(`runtimes-provider-${width}.png`) });
    await providers.getByRole("button", { name: "OpenRouter" }).click();
    await expect(dialog).toContainText("Paste your OpenRouter API key in the form.");
    await expect(dialog.getByRole("link", { name: "openrouter.ai/keys" })).toHaveAttribute("href", "https://openrouter.ai/keys");
    await dialog.getByLabel("Sealed reply").fill(`sealed.v1.${FORM}.QUJDRA`);
    await dialog.getByRole("button", { name: "Send to node" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row("Opencode 1")).toContainText("working");
    // Working: one more provider.
    await row("Opencode 1").getByRole("button", { name: "Add provider" }).click();
    await expect(dialog.getByRole("group", { name: "Provider" })).toBeVisible();
    await dialog.getByRole("button", { name: "Done" }).click();

    // Antigravity: the Google sign-in link, then the code in the form.
    await addRuntime(page, "Antigravity");
    await dialog.getByRole("button", { name: "Google sign-in" }).click();
    await expect(dialog.getByRole("link", { name: /accounts\.google\.com/ })).toBeVisible();
    await expect(dialog).toContainText("Then paste the code the page shows");
    await dialog.getByRole("button", { name: "Cancel add" }).click();
    await expect(row("Antigravity 1")).toHaveCount(0);

    // Claude: its own methods, and other providers one step away.
    await row("Claude 1").getByRole("button", { name: "Re-login" }).click();
    await expect(dialog.getByRole("group", { name: "Provider" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Other provider…" }).click();
    await expect(dialog.getByRole("group", { name: "Provider" }).getByRole("button")).toHaveText(["OpenRouter", "DeepSeek", "Other…"]);
    await dialog.getByRole("button", { name: "Other…" }).click();
    await expect(dialog).toContainText("Give the server's base URL and its API key in the form.");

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

// An add abandoned by leaving the view (Back, another page, or the New Bot
// dialog closed) cancels it too: no runtime left waiting (task 3017).
test("runtimes add abandoned by leaving the view", async ({ page }) => {
  await mockDesk(page);
  const calls = await mockRuntimes(page);
  await page.goto("/?server=http://axe.test");
  await openView(page, "Settings");
  await addRuntime(page, "Codex");
  await expect(page.getByRole("dialog", { name: "Sign in to Codex 2" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect
    .poll(() => calls.map((c) => `${c.method} ${c.path}`))
    .toEqual(["POST /api/runtimes", "DELETE /api/runtimes/codex-2?pending=1"]);
});

// The runtimes a node without a registry runs on are its own: no Add and no
// config keys (owner pref #5412).
test("runtimes on a node without a registry", async ({ page }) => {
  await mockDesk(page);
  await page.route(/^http:\/\/axe\.test\/api\/runtimes$/, (route) =>
    route.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, json: { managed: false, runtimes: [], harnesses: HARNESSES } }),
  );
  await page.goto("/settings?server=http://axe.test");
  const { section, addButton } = settings(page);
  await expect(section).toContainText("set up on the machine it runs on");
  await expect(section).not.toContainText(/\[runtimes\]|\[agents/);
  await expect(addButton).toHaveCount(0);
});

// With several nodes Settings groups the runtimes by node (task 3724; the
// cross-node matrix before, task 3644): every node's runtimes are read
// with `?node=`, and an add names the node it was asked for.
test("runtimes with several nodes name the node", async ({ page }) => {
  await mockDesk(page);
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Content-Type" };
  const seen: string[] = [];
  await page.route(/^http:\/\/axe\.test\/api\/nodes$/, (route) =>
    route.fulfill({ headers: cors, json: [{ name: "a", state: "active", connected: true }, { name: "b", state: "active", connected: true }] }),
  );
  await page.route(/^http:\/\/axe\.test\/api\/runtimes(\/.*)?(\?.*)?$/, (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    seen.push(`${req.method()} ${url.pathname}${url.search}`);
    const node = url.searchParams.get("node");
    if (req.method() === "POST") return route.fulfill({ headers: cors, json: { runtime: "codex-9" } });
    const name = node === "b" ? "codex-2" : "claude-1";
    return route.fulfill({
      headers: cors,
      json: { managed: true, report_age_seconds: 1, harnesses: HARNESSES, runtimes: [{ name, harness: name.startsWith("codex") ? "codex" : "claude-code", state: "ok", healthy: true, logins: [] }] },
    });
  });
  await page.goto("/settings?server=http://axe.test");
  const { section, dialog } = settings(page);
  const group = (n: string) => section.locator(`[data-runtime-node="${n}"]`);
  await expect(group("a").locator("[data-runtime]:visible")).toHaveText(/Claude 1/);
  await expect(group("b").locator("[data-runtime]:visible")).toHaveText(/Codex 2/);
  expect(seen).toContain("GET /api/runtimes?node=a");
  expect(seen).toContain("GET /api/runtimes?node=b");
  // Add runtime asks which node; a Codex added on b goes to b.
  await section.getByRole("button", { name: "Add runtime" }).click();
  await expect(dialog.getByRole("radio", { name: /^a/ })).toBeChecked();
  await dialog.getByRole("radio", { name: /^b/ }).check();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog).toHaveAccessibleName("Add runtime on b");
  await dialog.getByRole("radio", { name: /^Codex/ }).check();
  await dialog.getByRole("button", { name: "Add Codex" }).click();
  await expect.poll(() => seen).toContain("POST /api/runtimes?node=b");
});

// Every runtime action waits visibly on the server: the pressed
// control is busy (spinner, aria-busy, inert) until the write answers, the
// group's other controls are disabled, then the view returns to normal.
for (const theme of ["dark", "light"]) {
  test(`runtimes pending states ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    await mockRuntimes(page);
    const hold = await holdWrites(page, /http:\/\/axe\.test\/api\/(runtimes|forms)(\/.*)?$/);
    await page.goto("/?server=http://axe.test");
    await openView(page, "Settings");
    const { row, dialog } = settings(page);
    // CSS, not a role: the page behind the dialog is aria-hidden.
    const button = (name: string, label: string) => row(name).locator("button", { hasText: label });

    // Connect a runtime: Log in, then the method, waits for the node's login.
    await row("Codex 1").getByRole("button", { name: "Log in" }).click();
    await expect(dialog).toHaveAccessibleName("Sign in to Codex 1");
    const method = dialog.getByRole("button", { name: "Paste API key" });
    await method.click();
    await expectBusy(method);
    await expect(dialog.getByRole("button", { name: "Device code" })).toBeDisabled();
    await expectBusy(button("Codex 1", "Log in"));
    await expect(button("Claude 1", "Re-login")).toBeDisabled();
    await dialog.screenshot({ path: info.outputPath(`pending-runtime-login-${theme}.png`) });
    // A second press does nothing while it waits.
    await method.click({ force: true });
    hold.release();
    await expect(dialog.getByRole("link", { name: "sealed form" })).toBeVisible();
    await expectSettled(button("Codex 1", "Log in"));

    // Send to node waits for the sealed reply's delivery.
    await dialog.getByLabel("Sealed reply").fill(`sealed.v1.${FORM}.QUJDRA`);
    const send = dialog.getByRole("button", { name: "Send to node" });
    await send.click();
    await expectBusy(send);
    await dialog.screenshot({ path: info.outputPath(`pending-runtime-send-${theme}.png`) });
    hold.release();
    await expect(dialog).toHaveCount(0);

    // Row actions: the pressed one is busy, the others wait.
    const retry = row("Claude 2").getByRole("button", { name: "Retry" });
    await retry.click();
    await expectBusy(retry);
    await expect(row("Claude 2").getByRole("button", { name: "Remove…" })).toBeDisabled();
    await expect(row("Claude 1").getByRole("button", { name: "Re-login" })).toBeDisabled();
    await settings(page).section.screenshot({ path: info.outputPath(`pending-runtime-retry-${theme}.png`) });
    hold.release();
    await expectSettled(retry);
    await expect(retry).toBeEnabled();
  });
}

// The first add of a tool installs its CLI before it can sign in (task
// 4271): the dialog says so while it waits, then offers the sign-in
// choices by itself; a slow login start says what it waits on.
for (const theme of ["dark", "light"]) {
  test(`runtimes add waits for its CLI install ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockDesk(page);
    const calls = await mockRuntimes(page, { installReads: 3, loginDelayMs: 1500 });
    const reported = await nodeReports(page);
    await page.goto("/settings?server=http://axe.test");
    const { dialog } = settings(page);
    await addRuntime(page, "Codex");
    await expect(dialog).toHaveAccessibleName("Sign in to Codex 2");
    await expect(dialog).toContainText("Installing the Codex CLI on the node.");
    await expect(dialog.getByRole("status", { name: /^Installing the Codex CLI/ })).toBeVisible();
    await dialog.screenshot({ path: info.outputPath(`runtimes-installing-${theme}.png`), animations: "disabled" });
    // Installed: the choices open in the same dialog, nothing pressed. The
    // node's report of each step reads the list again.
    for (let i = 0; i < 3; i++) await reported();
    await expect(dialog.getByRole("button", { name: "Device code" })).toBeVisible({ timeout: 10_000 });
    await expect(dialog).not.toContainText("Installing the Codex CLI");
    await dialog.getByRole("button", { name: "Device code" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Starting the login on the node…");
    await dialog.screenshot({ path: info.outputPath(`runtimes-login-starting-${theme}.png`), animations: "disabled" });
    await expect(dialog.getByRole("link", { name: "https://auth.openai.com/codex/device" })).toBeVisible();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/runtimes", "POST /api/runtimes/codex-2/login"]);
  });
}

test("runtimes add whose CLI install fails says why", async ({ page }) => {
  await mockDesk(page);
  await mockRuntimes(page, { installReads: 1, installError: "npm install @openai/codex failed: EACCES" });
  const reported = await nodeReports(page);
  await page.goto("/settings?server=http://axe.test");
  const { row, dialog } = settings(page);
  await addRuntime(page, "Codex");
  await reported();
  await expect(dialog.getByRole("alert")).toContainText(
    "The Codex CLI could not be installed on the node: npm install @openai/codex failed: EACCES",
  );
  await expect(dialog.getByRole("button", { name: "Device code" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel add" }).click();
  await expect(row("Codex 2")).toHaveCount(0);
});

// Log in again while a device login runs on the node (task 4271): the
// first start's answer was lost (the node started it anyway), and the
// second gets that login back from the server (the node resumes it): its
// link and code, no "already in progress" error.
test("runtimes log in again resumes the running sign-in", async ({ page }) => {
  await mockDesk(page);
  const calls = await mockRuntimes(page, { lateLogins: 1 });
  await page.goto("/settings?server=http://axe.test");
  const { row, dialog } = settings(page);
  await row("Codex 1").getByRole("button", { name: "Log in" }).click();
  await dialog.getByRole("button", { name: "Device code" }).click();
  await expect(notice(page, "the node did not answer in time (HTTP 504).")).toBeVisible();
  await dialog.getByRole("button", { name: "Device code" }).click();
  await expect(dialog.getByRole("link", { name: "https://auth.openai.com/codex/device" })).toBeVisible();
  await expect(dialog).toContainText("WXYZ-12AB3");
  await expect(page.getByText(/already in progress/)).toHaveCount(0);
  expect(calls.filter((c) => c.path.endsWith("/login")).map((c) => c.path)).toEqual([
    "/api/runtimes/codex-1/login",
    "/api/runtimes/codex-1/login",
  ]);
});
