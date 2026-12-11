import { test, expect, type Route } from "@playwright/test";
import { mockDesk } from "./fixtures";

// Settings → API Keys & Sessions (task 3275, store doc
// harvis/docs/decisions/axe-chat-channel.md §3.1): the owner's live CLI keys
// and browser sessions, a new key shown once, and revoke. Synthetic fixtures only.
type Token = {
  id: number;
  principal: string;
  kind: string;
  label: string | null;
  role_override: string | null;
  run_id: number | null;
  context_id: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

const SECRET = "axe_k_SYNTHETIC-not-a-real-key-0123456789abcdefghij";

test("Settings lists keys and sessions, creates a key shown once and revokes one", async ({ page }, info) => {
  const tokens: Token[] = [
    {
      id: 7,
      principal: "owner",
      kind: "session",
      label: "login link 6",
      role_override: null,
      run_id: null,
      context_id: null,
      expires_at: "2027-01-10T10:00:00Z",
      last_used_at: "2026-12-11T10:00:00Z",
      revoked_at: null,
      created_at: "2026-12-11T09:00:00Z",
    },
    {
      id: 3,
      principal: "node:default",
      kind: "api_key",
      label: "co-located node",
      role_override: null,
      run_id: null,
      context_id: null,
      expires_at: null,
      last_used_at: "2026-12-11T10:01:00Z",
      revoked_at: null,
      created_at: "2026-12-10T09:00:00Z",
    },
  ];
  const calls: { method: string; path: string; body: unknown }[] = [];
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  await mockDesk(page);
  await page.route(/^http:\/\/axe\.test\/api\/tokens(\/\d+)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const m = req.method();
    if (m === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const body = req.postData() ? JSON.parse(req.postData()!) : null;
    if (m !== "GET") calls.push({ method: m, path, body });
    if (m === "GET") return reply(route, { tokens: tokens.filter((t) => !t.revoked_at), current: 7 });
    if (m === "POST") {
      const t: Token = {
        id: 9,
        principal: "owner",
        kind: "api_key",
        label: body.label,
        role_override: null,
        run_id: null,
        context_id: null,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
        created_at: "2026-12-11T10:02:00Z",
      };
      tokens.unshift(t);
      return reply(route, { token: t, secret: SECRET }, 201);
    }
    const id = Number(path.split("/").at(-1));
    const t = tokens.find((x) => x.id === id)!;
    t.revoked_at = "2026-12-11T10:03:00Z";
    return reply(route, t);
  });
  await page.goto("/settings?server=http://axe.test&section=keys");
  const card = page.getByRole("region", { name: "API Keys & Sessions" });
  await expect(page.getByRole("heading", { name: "API Keys & Sessions", level: 2 })).toBeFocused();
  await expect(card.locator("[data-token='7']")).toContainText("Browser session");
  await expect(card.locator("[data-token='7']")).toContainText("(this browser)");
  await expect(card.locator("[data-token='3']")).toContainText("node:default");
  // A new key: its secret once, with a copy button, gone after Done.
  await card.getByRole("textbox", { name: "Label for the new key" }).fill("laptop");
  await card.getByRole("button", { name: "Create API key" }).click();
  const reveal = card.getByRole("group", { name: "New API key secret" });
  await expect(reveal).toContainText(SECRET);
  await expect(reveal.getByRole("button", { name: "Copy the new API key" })).toBeVisible();
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/tokens", body: { label: "laptop" } });
  await expect(card.locator("[data-token='9']")).toContainText("laptop");
  await page.screenshot({ path: info.outputPath("api-keys.png"), fullPage: true });
  await reveal.getByRole("button", { name: "Done" }).click();
  await expect(card.getByText(SECRET)).toHaveCount(0);
  // Revoke asks once, then the row goes.
  await card.locator("[data-token='3']").getByRole("button", { name: "Revoke…" }).click();
  await card.getByRole("group", { name: "Revoke co-located node?" }).getByRole("button", { name: "Revoke" }).click();
  await expect(card.getByRole("status")).toHaveText("Revoked api key co-located node.");
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/tokens/3" });
  await expect(card.locator("[data-token='3']")).toHaveCount(0);
});
