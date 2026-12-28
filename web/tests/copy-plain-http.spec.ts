import { test, expect, type Page } from "@playwright/test";
import { mockDesk } from "./fixtures";

// Copy on a plain-http portal (task 3354, owner #9352): http://axe.hlab is
// not a secure context, so `navigator.clipboard` is missing there. The page
// is opened on a non-loopback http host name (mapped to the test server) so
// the browser treats it as insecure, as hlab is. Synthetic fixtures only.
test.use({ launchOptions: { args: ["--host-resolver-rules=MAP axe-plain.test 127.0.0.1"] } });

const SECRET = "axe_k_SYNTHETIC-plain-http-0123456789abcdefghij";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Content-Type" };

async function newKey(page: Page, baseURL: string) {
  await mockDesk(page);
  await page.route(/^http:\/\/axe\.test\/api\/iam\//, (route) => route.fulfill({ json: { bindings: [] }, headers: cors }));
  await page.route(/^http:\/\/axe\.test\/api\/tokens/, (route) => {
    const m = route.request().method();
    if (m === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (m === "POST")
      return route.fulfill({
        status: 201,
        headers: cors,
        json: {
          token: { id: 9, principal: "owner", kind: "api_key", label: "laptop", role_override: null, run_id: null, context_id: null, expires_at: null, last_used_at: null, revoked_at: null, created_at: "2026-12-12T10:00:00Z" },
          secret: SECRET,
        },
      });
    return route.fulfill({ json: { tokens: [], current: null }, headers: cors });
  });
  // Records what a copy put on the clipboard (an insecure page cannot read it back).
  await page.addInitScript(() => {
    document.addEventListener("copy", () => {
      (window as unknown as { copied: string }).copied = String(document.getSelection());
    });
  });
  const port = new URL(baseURL).port;
  await page.goto(`http://axe-plain.test:${port}/access?server=http://axe.test&section=keys`);
  expect(await page.evaluate(() => [window.isSecureContext, "clipboard" in navigator])).toEqual([false, false]);
  const card = page.getByRole("region", { name: "API Keys & Sessions" });
  await card.getByRole("button", { name: "Create API key…" }).click();
  const dialog = page.getByRole("dialog", { name: "New API key" });
  await dialog.getByRole("textbox", { name: "Label for the new key" }).fill("laptop");
  await dialog.getByRole("button", { name: "Create API key", exact: true }).click();
  return page.getByRole("dialog").getByRole("group", { name: "New API key secret" });
}

test("Copy works on a plain-http origin", async ({ page, baseURL }) => {
  const reveal = await newKey(page, baseURL!);
  const copy = reveal.getByRole("button", { name: "Copy the new API key" });
  await copy.click();
  await expect(copy.getByText("Copied")).toHaveAttribute("data-hidden", "false");
  expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe(SECRET);
  await expect(reveal.getByText("Select and copy")).toHaveCount(0);
});

test("when nothing can copy, the key is selected and says so", async ({ page, baseURL }, info) => {
  await page.addInitScript(() => {
    document.execCommand = () => false;
  });
  const reveal = await newKey(page, baseURL!);
  const copy = reveal.getByRole("button", { name: "Copy the new API key" });
  await copy.click();
  await expect(reveal.getByRole("status")).toContainText("Select and copy");
  await expect(copy.getByText("Copied")).toHaveAttribute("data-hidden", "true");
  expect(await page.evaluate(() => String(window.getSelection()))).toBe(SECRET);
  await page.screenshot({ path: info.outputPath("select-and-copy.png") });
});

test("folder doc code copies via selection and reports a failed retry", async ({ page, baseURL }) => {
  await mockDesk(page);
  const plain = "  echo '<ready>'\n\n\tfinish";
  const samples = "```\n" + plain + "\n```";
  const V = "c".repeat(40);
  await page.route("http://axe.test/api/session", (route) => route.fulfill({ headers: cors, json: { read: true } }));
  await page.route("http://axe.test/api/docs/file**", (route) => route.fulfill({
    headers: cors,
    json: { path: "guide", version: V, kind: "folder", files: [{ path: "examples.md", content: samples }] },
  }));
  await page.goto(`http://axe-plain.test:${new URL(baseURL!).port}/d/guide?server=http://axe.test`);
  const copy = page.getByRole("button", { name: "Copy code" }).last();
  await expect(copy).toBeVisible();
  expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
  await page.evaluate(() => {
    document.addEventListener("copy", () => { document.body.dataset.copied = String(getSelection()); }, { once: true });
  });
  await copy.click();
  await expect(copy.locator('[data-label="Copied"]')).toHaveAttribute("data-hidden", "false");
  expect(await page.evaluate(() => document.body.dataset.copied)).toBe(plain);
  await page.evaluate(() => { document.execCommand = () => false; });
  await copy.click();
  await expect(page.locator("h2", { hasText: "Copy failed; select the text" })).toBeVisible();
  await expect(copy.locator('[data-label="Copy"]')).toHaveAttribute("data-hidden", "false");
});
