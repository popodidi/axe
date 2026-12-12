import { test, expect, type Route } from "@playwright/test";
import { mockDesk } from "./fixtures";
import { openView } from "./nav";

// Access (task 3354): the IAM bindings, read only, and API Keys & Sessions
// (task 3275, store doc harvis/docs/decisions/axe-chat-channel.md §3.1;
// moved from Settings): the live CLI keys and browser sessions with the role
// each acts with, a new key shown once, and revoke. Synthetic fixtures only.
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

type Binding = {
  id: number;
  principal: string;
  grant_kind: string;
  grant: string;
  resource: string;
  created_by: string;
  created_at: string;
};
const bindings: Binding[] = [
  [3, "node:default", "role", "roles/node.default", "*"],
  [1, "owner", "role", "roles/owner", "*"],
  [8, "bot:rake-quant", "perm", "rule.rw", "*"],
  [7, "bot:rake-quant", "role", "roles/bot.default", "*"],
  [9, "group:local_bots", "perm", "bot.reach", "bot:cos"],
].map(([id, principal, grant_kind, grant, resource]) => ({
  id: id as number,
  principal: principal as string,
  grant_kind: grant_kind as string,
  grant: grant as string,
  resource: resource as string,
  created_by: id === 8 ? "owner" : "system",
  created_at: "2026-12-11T09:00:00Z",
}));

const SECRET = "axe_k_SYNTHETIC-not-a-real-key-0123456789abcdefghij";

test("Access lists bindings and keys with their roles, creates a key shown once and revokes one", async ({ page }, info) => {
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
    {
      id: 5,
      principal: "bot:rake-quant",
      kind: "api_key",
      label: "rake service",
      role_override: null,
      run_id: null,
      context_id: null,
      expires_at: null,
      last_used_at: null,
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
  const writes: string[] = [];
  await page.route(/^http:\/\/axe\.test\/api\/iam\//, (route) => {
    if (route.request().method() !== "GET") writes.push(route.request().url());
    return reply(route, { bindings });
  });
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
  // An old Settings link to the keys lands on Access.
  await page.goto("/settings?server=http://axe.test&section=keys");
  await expect(page).toHaveURL(/\/access\?server=[^&]+&section=keys$/);
  const card = page.getByRole("region", { name: "API Keys & Sessions" });
  await expect(page.getByRole("heading", { name: "API Keys & Sessions", level: 2 })).toBeFocused();
  await expect(card.locator("[data-token='7']")).toContainText("Browser session");
  await expect(card.locator("[data-token='7']")).toContainText("(this browser)");
  await expect(card.locator("[data-token='3']")).toContainText("node:default");
  // Each key shows the role it acts with (owner #9350), not owner by default.
  const role = (id: number) => card.locator(`[data-token='${id}'] td`).nth(3);
  await expect(role(7)).toHaveText("roles/owner");
  await expect(role(3)).toHaveText("roles/node.default");
  await expect(role(5)).toHaveText("roles/bot.default");
  // Permissions: one row per binding, owner first, read only.
  const iam = page.getByRole("region", { name: "Permissions" });
  await expect(iam.locator("tbody tr")).toHaveCount(5);
  await expect(iam.locator("tbody tr td:first-child")).toHaveText([
    "owner",
    "group:local_bots",
    "bot:rake-quant",
    "bot:rake-quant",
    "node:default",
  ]);
  await expect(iam.locator("[data-binding='8']")).toContainText("rule.rw");
  await expect(iam.locator("[data-binding='8']")).toContainText("permission");
  await expect(iam.locator("[data-binding='9'] td").nth(4)).toHaveText("bot:cos");
  await expect(iam.getByRole("button")).toHaveCount(0);
  await expect(iam).not.toContainText("axe iam");
  await page.screenshot({ path: info.outputPath("access.png"), fullPage: true });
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
  expect(writes).toEqual([]);
});

test("Settings no longer holds API keys; Access sits beside it in the nav", async ({ page }, info) => {
  await mockDesk(page);
  await page.route(/^http:\/\/axe\.test\/api\/(tokens|iam\/bindings)/, (route) =>
    route.fulfill({ json: { tokens: [], current: null, bindings: [] }, headers: { "Access-Control-Allow-Origin": "*" } }),
  );
  await page.goto("/tasks?server=http://axe.test");
  await openView(page, "Settings");
  await expect(page.getByRole("heading", { name: "Owner", level: 2 })).toBeVisible();
  await expect(page.getByRole("region", { name: "API Keys & Sessions" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("settings.png"), fullPage: true });
  await openView(page, "Access");
  await expect(page).toHaveURL(/\/access\?/);
  await expect(page.getByRole("region", { name: "API Keys & Sessions" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Permissions" }).getByText("No bindings yet.")).toBeVisible();
});
