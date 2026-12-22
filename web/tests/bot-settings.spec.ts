import { test, expect, type Page, type Route } from "@playwright/test";
import { bots as fixtureBots, mockBots } from "./bots-fixture";
import { scriptedFeed } from "./feed";
import { choose, notice } from "./fixtures";
import { openView } from "./nav";
import { expectBusy, expectSettled, holdWrites } from "./pending";

// Bot creation and the Telegram channel in the portal (task 2995, design
// §3.4.1, §3.4.8): the New Bot dialog, the bot pane's Settings tab with the
// Telegram card through its states (not connected → pairing link + QR →
// active, disable/enable, replace token, error, disconnect), the list badge
// and Settings → Owner. Synthetic fixtures; each write is recorded.
const TOKEN = "123456:SECRET-scratch-token";
const TOKEN2 = "123456:SECRET-scratch-rotated";
const PAIR = "https://t.me/scratch_axe_bot?start=AbCdEfGhIjKlMnOpQrStUv";

type Ch = Record<string, unknown> & { state: string; chats: number[] };

async function mockSettings(page: Page, opts: { runtimesReady?: boolean; nodes?: boolean } = {}) {
  await mockBots(page);
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  const now = () => new Date().toISOString();
  let owner: Record<string, unknown> | null = null;
  const st: { created: Record<string, unknown> | null; channel: Ch | null } = { created: null, channel: null };
  const view = (c: Ch) => ({
    id: 7,
    bot: "scratch",
    kind: "telegram",
    external_id: "999",
    username: "scratch_axe_bot",
    ops: false,
    options: { thinking_activity: false },
    owner_paired: !!owner,
    has_token: true,
    last_ok_at: null,
    last_error: null,
    created_at: now(),
    updated_at: now(),
    running: c.state === "active" || c.state === "pairing",
    ...c,
  });
  const ready = opts.runtimesReady ?? true;
  const runtimes = {
    managed: true,
    stale: false,
    report_age_seconds: 2,
    runtimes: [
      { name: "claude-1", harness: "claude-code", state: ready ? "ok" : "needs_login", healthy: ready, logins: [] },
      { name: "codex-1", harness: "codex", state: "needs_login", healthy: false, logins: [] },
    ],
    harnesses: [
      { harness: "claude-code", display: "Claude" },
      { harness: "codex", display: "Codex" },
    ],
  };
  // Two nodes (task 3574): b has only codex-2.
  const onB = { ...runtimes, runtimes: [{ name: "codex-2", harness: "codex", state: "ok", healthy: true, logins: [] }] };
  const nodes = [
    { name: "a", state: "active", connected: true },
    { name: "b", state: "active", connected: true },
  ];
  await page.route(/^http:\/\/axe\.test\/api\/(bots|owner|runtimes|nodes)(\/.*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const m = req.method();
    if (m === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const body = req.postData() ? JSON.parse(req.postData()!) : {};
    if (m !== "GET") calls.push({ method: m, path, body });
    if (path === "/api/nodes") return opts.nodes ? reply(route, nodes) : route.fallback();
    if (path === "/api/runtimes") return reply(route, url.searchParams.get("node") === "b" ? onB : runtimes);
    if (path === "/api/owner/identities") return reply(route, { identities: owner ? [owner] : [] });
    if (path === "/api/owner/identities/telegram" && m === "DELETE") {
      owner = null;
      return reply(route, { removed: true });
    }
    if (path === "/api/bots" && m === "POST") {
      st.created = {
        ...fixtureBots[0],
        ...body.bot,
        node: `node:${body.node ?? "a"}`,
        state: "active",
        live_run: null,
        queued: 1,
        id: 3,
        conduct: "",
        notes: "",
        nudge_after_seconds: 600,
        session_agent: null,
        session_id: null,
        resume_count: 0,
        created_at: now(),
        updated_at: now(),
      };
      return reply(route, st.created, 201);
    }
    if (path === "/api/bots" && m === "GET") {
      const list = fixtureBots.map((b) =>
        b.name === "ops-bot" ? { ...b, telegram: { state: "active", username: "ops_helper_bot", ops: true } } : { ...b, telegram: null },
      );
      if (st.created)
        list.push({
          ...(st.created as (typeof list)[number]),
          telegram: st.channel ? { state: st.channel.state, username: "scratch_axe_bot", ops: false } : null,
        });
      return reply(route, list);
    }
    const ch = path.match(/^\/api\/bots\/([^/]+)\/channels(?:\/telegram(?:\/(pair))?)?$/);
    if (ch) {
      const c = st.channel;
      if (m === "GET") return reply(route, { channels: ch[1] === "scratch" && c ? [view(c)] : [] });
      if (m === "PUT") {
        if (body.token !== TOKEN) return reply(route, { error: "invalid token: Telegram says Unauthorized" }, 400);
        st.channel = { state: "pairing", chats: [] };
        return reply(route, { ...view(st.channel), pair_url: PAIR, expires_at: new Date(Date.now() + 600000).toISOString() }, 201);
      }
      if (!c) return reply(route, { error: "no channel" }, 404);
      if (m === "POST" && ch[2] === "pair")
        return reply(route, { ...view(c), pair_url: PAIR, expires_at: new Date(Date.now() + 600000).toISOString() });
      if (m === "PATCH") {
        if (body.enabled === false) c.state = "disabled";
        if (body.enabled === true) c.state = c.chats.length ? "active" : "pairing";
        if (typeof body.ops === "boolean") c.ops = body.ops;
        if (body.options) c.options = { thinking_activity: false, ...(c.options as object), ...body.options };
        if (body.token) {
          c.state = c.chats.length ? "active" : "pairing";
          c.last_error = null;
        }
        return reply(route, view(c));
      }
      if (m === "DELETE") {
        st.channel = null;
        return reply(route, { deleted: true, bot: "scratch", kind: "telegram" });
      }
    }
    // The new bot's own reads; everything else is the bots fixture's.
    const own = path.match(/^\/api\/bots\/scratch(\/\w+)?$/);
    if (own && st.created) {
      const sub = own[1];
      if (!sub) {
        if (m === "PATCH") Object.assign(st.created, body);
        return reply(route, st.created);
      }
      if (sub === "/activity") return reply(route, { messages: [], task_actions: [] });
      if (sub === "/board") return reply(route, null, 404);
      return reply(route, []);
    }
    return route.fallback();
  });
  const feed = await scriptedFeed(page);
  /** The owner taps Start on the pairing link: the channel turns active, and the server says so. */
  const pair = () => {
    owner = { kind: "telegram", external_user_id: "111", display: "Owner Name", verified_at: now() };
    st.channel = { state: "active", chats: [111] };
    feed.change("*");
  };
  return { calls, st, pair };
}

for (const [theme, width] of [
  ["dark", 1440],
  ["light", 390],
] as const) {
  test(`new bot, telegram card and owner ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const { calls, st, pair } = await mockSettings(page);
    await page.goto("/bots?server=http://axe.test");
    const list = page.getByRole("region", { name: "Bots", exact: true });
    // The list badge: the bot's @handle (from GET /api/bots).
    await expect(list.locator("#bot-ops-bot")).toContainText("@ops_helper_bot");
    await expect(list.locator("#bot-watch-bot")).not.toContainText("@");

    // New bot: name, an optional label, runtime (the ready one by default).
    await list.getByRole("button", { name: "New bot" }).click();
    const dialog = page.getByRole("dialog", { name: "New bot" });
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await dialog.getByLabel("Name").fill("Bad_Name");
    await expect(dialog).toContainText("Lowercase letters");
    await expect(dialog.getByRole("button", { name: "Create bot" })).toBeDisabled();
    await dialog.getByLabel("Name").fill("scratch");
    await dialog.getByLabel("Label").fill("");
    await expect(dialog.getByRole("button", { name: "Create bot" })).toBeEnabled();
    await dialog.getByLabel("Label").fill("lab");
    await expect(dialog.getByLabel("Runtime")).toContainText("Claude 1");
    await dialog.getByLabel("Identity (optional)").fill("A scratch bot.");
    await page.screenshot({ path: info.outputPath(`new-bot-${theme}-${width}.png`), fullPage: true });
    await dialog.getByRole("button", { name: "Create bot" }).click();
    await expect(page).toHaveURL(/\/bots\/scratch\?.*tab=settings/);
    expect(calls.find((c) => c.path === "/api/bots")?.body).toEqual({
      bot: { name: "scratch", labels: ["lab"], agent: "claude-1", identity: "A scratch bot." },
    });

    // Settings tab, not connected: BotFather's steps and a password field.
    const pane = page.locator("#bot-detail");
    const card = pane.getByRole("region", { name: "Telegram" });
    await expect(card).toContainText("Not connected");
    await expect(card).toContainText("/newbot");
    const tokenField = card.getByLabel("Bot token");
    await expect(tokenField).toHaveAttribute("type", "password");
    await tokenField.fill("not a token");
    await expect(card.getByRole("button", { name: "Connect" })).toBeDisabled();
    await tokenField.fill("123456:wrong");
    await card.getByRole("button", { name: "Connect" }).click();
    await expect(card.getByRole("alert")).toHaveText("Invalid token: Telegram says Unauthorized (HTTP 400).");
    await tokenField.fill(TOKEN);
    await card.getByRole("button", { name: "Connect" }).click();

    // Pairing: the one-use link and its QR.
    await expect(card).toContainText("Pairing");
    await expect(card.getByRole("link", { name: PAIR })).toHaveAttribute("href", PAIR);
    const qr = card.getByRole("img", { name: `QR code for ${PAIR}` });
    await expect(qr).toBeVisible();
    await expect(qr).toHaveAttribute("data-qr", PAIR);
    await expect(card).toContainText(/valid for 10 min/);
    await card.screenshot({ path: info.outputPath(`telegram-pairing-${theme}-${width}.png`) });
    // The token never shows on the page.
    expect(await page.content()).not.toContain("SECRET");

    // The owner taps Start: the card flips to active without a reload.
    pair();
    await expect(card).toContainText("Active", { timeout: 10000 });
    await expect(card).toContainText("Owner Name (111)");
    await expect(card.getByRole("img")).toHaveCount(0);
    await card.screenshot({ path: info.outputPath(`telegram-active-${theme}-${width}.png`) });

    // Toggles: ops bot, activity line. No portal-links toggle: Telegram's
    // portal links follow [server] domain (task 3053).
    await card.getByLabel(/Ops bot/).check();
    await expect(card.getByRole("status")).toContainText("Now the ops bot.");
    await expect(card.getByLabel(/Portal links/)).toHaveCount(0);
    await card.getByLabel(/Activity line/).check();
    await expect(card.getByLabel(/Activity line/)).toBeChecked();

    // Re-pair gives a new link and keeps the chats.
    await card.getByRole("button", { name: "Re-pair" }).click();
    await expect(card.getByRole("img", { name: `QR code for ${PAIR}` })).toBeVisible();

    // Disable, then enable.
    await card.getByRole("button", { name: "Disable" }).click();
    await expect(card).toContainText("Disabled");
    await card.getByRole("button", { name: "Enable" }).click();
    await expect(card).toContainText("Active");

    // Replace token.
    await card.getByRole("button", { name: "Replace token" }).click();
    const replace = card.getByRole("form", { name: "Replace token" });
    await replace.getByLabel("New bot token").fill(TOKEN2);
    await replace.getByRole("button", { name: "Replace token" }).click();
    await expect(card.getByRole("status")).toContainText("Token replaced.");

    // Error: the message and its one fix.
    st.channel!.state = "error";
    st.channel!.last_error = "token unreadable, replace token";
    await pane.getByRole("tab", { name: /profile/i }).click();
    await pane.getByRole("tab", { name: /settings/i }).click();
    await expect(card.getByRole("alert")).toContainText("token unreadable");
    await card.getByRole("button", { name: "Replace token" }).click();
    await card.getByRole("form", { name: "Replace token" }).getByLabel("New bot token").fill(TOKEN2);
    await card.getByRole("form", { name: "Replace token" }).getByRole("button", { name: "Replace token" }).click();
    await expect(card).toContainText("Active");

    // Disconnect, confirmed.
    await card.getByRole("button", { name: "Disconnect…" }).click();
    await card.getByRole("button", { name: "Disconnect @scratch_axe_bot" }).click();
    await expect(card).toContainText("Not connected");

    const writes = calls.filter((c) => c.path.includes("/channels/")).map((c) => `${c.method} ${JSON.stringify(c.body)}`);
    expect(writes).toEqual([
      `PUT {"token":"123456:wrong","take_over":false}`,
      `PUT {"token":"${TOKEN}","take_over":false}`,
      `PATCH {"ops":true}`,
      `PATCH {"options":{"thinking_activity":true}}`,
      `POST {}`,
      `PATCH {"enabled":false}`,
      `PATCH {"enabled":true}`,
      `PATCH {"token":"${TOKEN2}"}`,
      `PATCH {"token":"${TOKEN2}"}`,
      `DELETE {}`,
    ]);

    // Runtime is the only basic the portal edits (task 3046): no labels,
    // identity or conduct fields; a runtime change is a PATCH with a reason.
    await expect(pane.getByRole("region", { name: "Basics" })).toHaveCount(0);
    for (const gone of ["Labels", "Identity", "Conduct"]) {
      await expect(pane.getByLabel(gone, { exact: true })).toHaveCount(0);
    }
    const runtimeCard = pane.getByRole("region", { name: "Runtime" });
    await expect(runtimeCard).toContainText("Changing the runtime starts a fresh session");
    await expect(runtimeCard.getByRole("button", { name: "Save" })).toBeDisabled();
    await choose(runtimeCard.getByLabel("Runtime", { exact: true }), "codex-1");
    await runtimeCard.getByRole("button", { name: "Save" }).click();
    await expect(runtimeCard.getByRole("status")).toContainText("Saved runtime codex-1");
    expect(calls.find((c) => c.method === "PATCH" && c.path === "/api/bots/scratch")?.body).toEqual({
      agent: "codex-1",
      why: "edited in the portal",
    });

    // No voice glossary card: voice correction was removed.
    await expect(pane.getByRole("region", { name: "Voice glossary" })).toHaveCount(0);

    // Settings → Owner: the paired identity and Reset owner.
    await openView(page, "Settings");
    await expect(page).toHaveURL(/\/settings(\?|$)/);
    const ownerPanel = page.getByRole("region", { name: "Owner" });
    await expect(ownerPanel).toContainText("Owner Name");
    await expect(ownerPanel).toContainText("111");
    await page.screenshot({ path: info.outputPath(`settings-owner-${theme}-${width}.png`), fullPage: true });
    await ownerPanel.getByRole("button", { name: "Reset owner…" }).click();
    const reset = page.getByRole("alertdialog", { name: "Reset owner?" });
    await expect(reset).toContainText("until someone pairs again");
    await page.screenshot({ path: info.outputPath(`settings-owner-reset-${theme}-${width}.png`) });
    await reset.getByRole("button", { name: "Reset owner", exact: true }).click();
    await expect(notice(page, "Owner reset. The next Telegram pairing sets the new owner.")).toBeVisible();
    await expect(ownerPanel).toContainText("No owner yet");
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/owner/identities/telegram" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test("new bot with several nodes lives on the node picked, with that node's runtimes", async ({ page }) => {
  const { calls } = await mockSettings(page, { nodes: true });
  await page.goto("/bots?server=http://axe.test");
  await page.getByRole("region", { name: "Bots", exact: true }).getByRole("button", { name: "New bot" }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  await dialog.getByLabel("Name").fill("scratch");
  // No node yet: nothing to create on.
  await expect(dialog.getByLabel("Node", { exact: true })).toContainText("Pick its node");
  await expect(dialog.getByRole("button", { name: "Create bot" })).toBeDisabled();
  await choose(dialog.getByLabel("Node", { exact: true }), "b");
  // Only b's runtimes are offered.
  await expect(dialog.getByLabel("Runtime", { exact: true })).toContainText("Codex 2");
  await dialog.getByLabel("Runtime", { exact: true }).click();
  await expect(page.locator('[role="listbox"] [role="option"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Create bot" }).click();
  await expect(page).toHaveURL(/\/bots\/scratch\?.*tab=settings/);
  expect(calls.find((c) => c.path === "/api/bots")?.body).toMatchObject({
    bot: { name: "scratch", agent: "codex-2" },
    node: "b",
  });
  // Its settings offer its own node's runtimes.
  const card = page.locator("#bot-detail").getByRole("region", { name: "Runtime" });
  await expect(card).toContainText("It lives on node b and uses only that node's runtimes.");
  await card.getByLabel("Runtime", { exact: true }).click();
  await expect(page.locator('[role="listbox"] [role="option"]')).toHaveText(["codex-2"]);
});

test("new bot with no runtime ready has the runtime step inline", async ({ page }) => {
  await mockSettings(page, { runtimesReady: false });
  await page.goto("/bots?server=http://axe.test");
  await page.getByRole("region", { name: "Bots", exact: true }).getByRole("button", { name: "New bot" }).click();
  const dialog = page.getByRole("dialog", { name: "New bot" });
  await expect(dialog.getByRole("alert")).toContainText("No runtime is ready yet");
  // A not-ready runtime can still be chosen; the bot waits for its login.
  await choose(dialog.getByLabel("Runtime", { exact: true }), "codex-1");
  await expect(dialog.getByLabel("Runtime", { exact: true })).toContainText("Codex 1 (not ready)");
  // The runtime step is inline (progressive setup, task 2996): the same
  // add and log-in actions as Settings → Runtimes.
  const step = dialog.getByRole("region", { name: "Connect a runtime" });
  await expect(step.getByRole("button", { name: /^Add Claude/ })).toBeVisible();
  await expect(step.locator("[data-runtime=codex-1]:visible")).toContainText("needs login");
  await step.getByRole("button", { name: "Open Runtimes" }).click();
  await expect(page).toHaveURL(/\/settings\?server=[^&]+&section=runtimes$/);
  await expect(page.locator("#settings-runtimes")).toBeFocused();
});

// Every write on a bot's pages waits visibly: the pressed control
// is busy (spinner, aria-busy, inert) until the server answers, the card's
// other controls are disabled, then it returns to normal with the usual note.
for (const theme of ["dark", "light"]) {
  test(`new bot and telegram pending states ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const { pair } = await mockSettings(page);
    const hold = await holdWrites(page, /^http:\/\/axe\.test\/api\/(bots|owner)(\/.*)?(\?.*)?$/);
    await page.goto("/bots?server=http://axe.test");
    const list = page.getByRole("region", { name: "Bots", exact: true });

    // Create bot (the dialog's busy confirm).
    await list.getByRole("button", { name: "New bot" }).click();
    const dialog = page.getByRole("dialog", { name: "New bot" });
    await dialog.getByLabel("Name").fill("scratch");
    const create = dialog.getByRole("button", { name: "Create bot" });
    await create.click();
    await expectBusy(create);
    await dialog.screenshot({ path: info.outputPath(`pending-new-bot-${theme}.png`) });
    hold.release();
    await expect(page).toHaveURL(/\/bots\/scratch\?.*tab=settings/);

    // Connect Telegram: the token check waits on the server.
    const pane = page.locator("#bot-detail");
    const card = pane.getByRole("region", { name: "Telegram" });
    await card.getByLabel("Bot token").fill(TOKEN);
    const connect = card.getByRole("button", { name: "Connect" });
    await connect.click();
    await expectBusy(connect);
    await card.screenshot({ path: info.outputPath(`pending-telegram-connect-${theme}.png`) });
    hold.release();
    await expect(card.getByRole("img", { name: `QR code for ${PAIR}` })).toBeVisible();

    // A new pairing link.
    const newLink = card.getByRole("button", { name: "New link" });
    await newLink.click();
    await expectBusy(newLink);
    await expect(card.getByRole("button", { name: "Disable" })).toBeDisabled();
    await card.screenshot({ path: info.outputPath(`pending-telegram-pair-${theme}.png`) });
    hold.release();
    await expectSettled(newLink);
    await expect(newLink).toBeEnabled();

    // Paired: Re-pair, then an option toggle.
    pair();
    await expect(card).toContainText("Active", { timeout: 10000 });
    const repair = card.getByRole("button", { name: "Re-pair" });
    await repair.click();
    await expectBusy(repair);
    await expect(card.getByRole("button", { name: "Disable" })).toBeDisabled();
    await card.screenshot({ path: info.outputPath(`pending-telegram-repair-${theme}.png`) });
    hold.release();
    await expectSettled(repair);
    const ops = card.getByLabel(/Ops bot/);
    await ops.check();
    await expect(ops).toHaveAttribute("aria-busy", "true");
    await expect(card.locator("label").filter({ hasText: "Ops bot" }).locator("[data-spinner]")).toBeVisible();
    await expect(card.getByLabel(/Activity line/)).toBeDisabled();
    await card.screenshot({ path: info.outputPath(`pending-telegram-toggle-${theme}.png`) });
    hold.release();
    await expect(card.getByRole("status")).toContainText("Now the ops bot.");
    await expect(ops).not.toHaveAttribute("aria-busy", "true");
    await expect(card.locator("[data-spinner]")).toHaveCount(0);
  });
}
