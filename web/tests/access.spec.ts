import { test, expect, type Route } from "@playwright/test";
import { mockDesk, notice } from "./fixtures";
import { openView } from "./nav";

// Access (task 3354): the IAM bindings, read only, and API Keys & Sessions
// (task 3275, store doc harvis/docs/decisions/axe-chat-channel.md §3.1;
// moved from Settings): the live CLI keys and browser sessions with the
// effective access of each (task 3371), a new key shown once, and revoke.
// Synthetic fixtures only.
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

test("Access lists bindings and keys with their roles, creates a key shown once and revokes one", async ({
  page,
}, info) => {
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
  // Each key shows its access (task 3371); with no `access` from the server
  // (an older one) the token's own principal and override decide.
  const role = (id: number) => card.locator(`[data-token='${id}'] td`).nth(3);
  await expect(card.getByRole("columnheader", { name: "Access" })).toBeVisible();
  await expect(card.getByRole("columnheader", { name: "Role" })).toHaveCount(0);
  await expect(role(7)).toHaveText("Full owner");
  await expect(role(3)).toHaveText("As node:default");
  await expect(role(5)).toHaveText("As bot:rake-quant");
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
  // A new key, in a Dialog: its secret once, with a copy button, gone after
  // Done; focus returns to the button that opened it.
  const mint = card.getByRole("button", { name: "Create API key…" });
  await mint.click();
  const dialog = page.getByRole("dialog", { name: "New API key" });
  await dialog.getByRole("textbox", { name: "Label for the new key" }).fill("laptop");
  await page.screenshot({ path: info.outputPath("api-keys-mint.png") });
  await dialog.getByRole("button", { name: "Create API key", exact: true }).click();
  const reveal = page.getByRole("dialog").getByRole("group", { name: "New API key secret" });
  await expect(reveal).toContainText(SECRET);
  await expect(reveal.getByRole("button", { name: "Copy the new API key" })).toBeVisible();
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/tokens", body: { label: "laptop" } });
  await page.screenshot({ path: info.outputPath("api-keys.png"), fullPage: true });
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(SECRET)).toHaveCount(0);
  await expect(mint).toBeFocused();
  await expect(card.locator("[data-token='9']")).toContainText("laptop");
  // Revoke asks once in an AlertDialog (the row's button keeps its width),
  // then the row goes.
  const revoke = (await card.locator("[data-token='3']").getByRole("button", { name: "Revoke…" }).elementHandle())!;
  const width = (await revoke.boundingBox())!.width;
  await revoke.click();
  const ask = page.getByRole("alertdialog", { name: "Revoke co-located node?" });
  await expect(ask).toBeVisible();
  expect((await revoke.boundingBox())!.width).toBe(width);
  await page.screenshot({ path: info.outputPath("api-keys-revoke.png") });
  await ask.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(notice(page, "Revoked api key co-located node.")).toBeVisible();
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/tokens/3" });
  await expect(card.locator("[data-token='3']")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("Settings no longer holds API keys; Access sits beside it in the nav", async ({ page }, info) => {
  await mockDesk(page);
  await page.route(/^http:\/\/axe\.test\/api\/(tokens|iam\/bindings)/, (route) =>
    route.fulfill({
      json: { tokens: [], current: null, bindings: [] },
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.goto("/tasks?server=http://axe.test");
  await openView(page, "Settings");
  await expect(page.getByRole("heading", { name: "Owner", level: 3 })).toBeVisible();
  await expect(page.getByRole("region", { name: "API Keys & Sessions" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("settings.png"), fullPage: true });
  await openView(page, "Access");
  await expect(page).toHaveURL(/\/access\?/);
  await expect(page.getByRole("region", { name: "API Keys & Sessions" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Permissions" }).getByText("No bindings yet.")).toBeVisible();
});

// Every permission (crates/axe-core/src/iam.rs `PERMS`), as the server lists
// the owner's.
const PERMS = [
  "meta.read",
  "login_link.create",
  "iam.admin",
  "node.manage",
  "dispatcher.claim",
  "dispatcher.report",
  "task.rw",
  "doc.rw",
  "blob.rw",
  "bot.read",
  "bot.self",
  "bot.reach",
  "bot.control",
  "chat.member",
  "service.manage",
  "runtime.manage",
  "goal.rw",
  "routine.rw",
  "rule.rw",
  "repo.rw",
  "form.rw",
  "ask.rw",
  "tunnel.rw",
  "admission.manage",
  "label.rename",
  "setup.rw",
  "owner.identity",
  "stats.read",
  "usage.rw",
  "backup",
];
const NODE = [
  "meta.read",
  "dispatcher.claim",
  "dispatcher.report",
  "task.rw",
  "doc.rw",
  "repo.rw",
  "bot.read",
  "bot.self",
  "bot.control",
  "stats.read",
];
const on = (perms: string[], resource = "*") => perms.map((perm) => ({ perm, resource }));
const tok = (id: number, principal: string, kind: string, label: string, role_override: string | null): Token => ({
  id,
  principal,
  kind,
  label,
  role_override,
  run_id: null,
  context_id: null,
  expires_at: kind === "session" ? "2027-01-10T10:00:00Z" : null,
  last_used_at: "2026-12-13T02:00:00Z",
  revoked_at: null,
  created_at: "2026-12-12T09:00:00Z",
});
const narrowedKeeps = ["meta.read", "login_link.create"];
const keyAccess = [
  { token: 7, mode: "owner", principal: "owner", role: null, perms: on(PERMS), removed: [] },
  {
    token: 11,
    mode: "narrowed",
    principal: "owner",
    role: "roles/ops.login_minter",
    perms: on(narrowedKeeps),
    removed: on(PERMS.filter((p) => !narrowedKeeps.includes(p))),
  },
  { token: 3, mode: "principal", principal: "node:default", role: null, perms: on(NODE), removed: [] },
  {
    token: 5,
    mode: "principal",
    principal: "bot:rake-quant",
    role: null,
    perms: [...on(["meta.read", "task.rw", "bot.self", "rule.rw"]), ...on(["bot.reach"], "bot:cos")],
    removed: [],
  },
];

for (const theme of ["dark", "light"] as const) {
  test(`Access column names each key's effective access and a row opens to what it keeps and loses (${theme})`, async ({
    page,
  }, info) => {
    await mockDesk(page);
    if (theme === "light") await page.addInitScript(() => localStorage.setItem("axe-theme", "light"));
    const headers = { "Access-Control-Allow-Origin": "*" };
    const writes: string[] = [];
    await page.route(/^http:\/\/axe\.test\/api\/(tokens|iam\/bindings)/, (route) => {
      if (route.request().method() !== "GET") writes.push(route.request().url());
      return route.fulfill({
        headers,
        json: {
          bindings,
          current: 7,
          tokens: [
            tok(7, "owner", "session", "login link 6", null),
            tok(11, "owner", "session", "login link 9 (ops)", "roles/ops.login_minter"),
            tok(3, "node:default", "api_key", "co-located node", null),
            tok(5, "bot:rake-quant", "api_key", "rake service", null),
          ],
          access: keyAccess,
        },
      });
    });
    await page.goto("/access?server=http://axe.test&section=keys");
    const card = page.getByRole("region", { name: "API Keys & Sessions" });
    const cell = (id: number) => card.locator(`[data-token='${id}'] td`).nth(3);
    await expect(cell(7)).toHaveText(/Full owner/);
    await expect(cell(11)).toHaveText(/Narrowed: roles\/ops\.login_minter/);
    await expect(cell(3)).toHaveText(/As node:default/);
    await expect(cell(5)).toHaveText(/As bot:rake-quant/);
    await expect(card.locator("[data-access-detail]")).toHaveCount(0);
    // The narrowed session: what it keeps, and what the override removes
    // versus its principal.
    const open = (id: number) => cell(id).getByRole("button");
    await open(11).click();
    await expect(open(11)).toHaveAttribute("aria-expanded", "true");
    const narrowed = card.locator("[data-access-detail='11']");
    await expect(narrowed).toContainText("Acts as owner, narrowed by roles/ops.login_minter");
    const keeps = narrowed.getByRole("region", { name: "Keeps" });
    await expect(keeps.locator("code")).toHaveText(narrowedKeeps);
    await expect(keeps.getByRole("heading")).toHaveText("Keeps (2)");
    const removed = narrowed.getByRole("region", { name: "Removed versus owner" });
    await expect(removed.getByRole("heading")).toHaveText(`Removed versus owner (${PERMS.length - 2})`);
    await expect(removed.locator("code", { hasText: "iam.admin" })).toBeVisible();
    await expect(removed.locator("code", { hasText: /^meta\.read$/ })).toHaveCount(0);
    // A bot key: its own grants, a bot-scoped one grouped under its bot; no
    // "removed" list without an override.
    await open(5).click();
    const bot = card.locator("[data-access-detail='5']");
    await expect(bot.getByRole("region", { name: "Permissions" }).locator("code")).toHaveCount(5);
    await expect(bot).toContainText("On bot:cos");
    await expect(bot.getByRole("region", { name: /Removed/ })).toHaveCount(0);
    await open(7).click();
    await expect(card.locator("[data-access-detail='7'] code")).toHaveCount(PERMS.length);
    // Read only: opening rows writes nothing and offers no CLI hints.
    for (const id of [7, 11, 5]) await expect(card.locator(`[data-access-detail='${id}']`)).not.toContainText("axe ");
    await expect(card.locator("[data-access-detail] button")).toHaveCount(0);
    await expect(bot).toContainText("Its bot.self on everything reaches only its own bot.");
    await expect(narrowed).not.toContainText("bot.self on everything");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.mouse.move(0, 0);
    await page.screenshot({ path: info.outputPath(`access-keys-${theme}.png`), fullPage: true });
    await open(7).click();
    await expect(card.locator("[data-access-detail='7']")).toHaveCount(0);
    await expect(open(7)).toHaveAttribute("aria-expanded", "false");
    expect(writes).toEqual([]);
  });
}
