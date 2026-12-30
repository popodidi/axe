/**
 * Settings → Nodes in real Chromium, light and dark, at a usual window and
 * the smallest one: the list, a node's page and each page of it, adding one
 * and the dialogs, with long names and long lists, nothing wider than the
 * pane, and what the window says while its server is away.
 */
import { expect, test, type Page } from "@playwright/test";

test.use({ actionTimeout: 5_000 });

const LONG = "build-machine-in-the-back-room-of-the-office";
const shots = process.env.AXE_LAB_SHOTS;
async function shot(page: Page, name: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
}

async function setup(page: Page, scheme: "dark" | "light", long: boolean) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor({ timeout: 20_000 });
  await page.evaluate(
    ({ theme, LONG, long }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { api } = (window as any).lab;
      const GiB = 2 ** 30;
      const now = Date.now();
      const ago = (min: number) => new Date(now - min * 60_000).toISOString();
      api.setProfiles({
        profiles: [{ id: "local-1", name: "This Mac", server: { mode: "local", dir: "/Users/alex/axe/server", listen: "127.0.0.1:8790" }, node: { enabled: true, dir: "/Users/alex/axe/node", hasKey: false }, client: {} }],
        activation: { activeId: "local-1", phase: "ready", server: "running", node: "running", runs: 1 },
        app: { ...api.profiles.app, theme },
      });
      api.nodes = [
        { name: "office-mini", state: "active", connected: true, here: true },
        { name: "studio-linux", state: "active", connected: true },
        { name: "attic-pc", state: "active", connected: false },
        ...(long ? [{ name: LONG, state: "draining", connected: true }, ...Array.from({ length: 9 }, (_, i) => ({ name: `rack-${i + 1}`, state: "active", connected: i % 3 !== 0 }))] : []),
      ];
      const on = (name: string, node: string, more: object = {}) => ({ name, agent: "claude-1", state: "active", archived: false, live_run: null, allowed_nodes: [`node:${node}`], ...more });
      const helpers = Array.from({ length: 14 }, (_, i) => `helper-${i + 1}`);
      const big = long ? LONG : "studio-linux";
      api.bots = [on("cos", "office-mini"), on("harbor", big, { live_run: 11 }), on("atlas", big), on("scout", big), ...(long ? helpers.map((n) => on(n, big)) : [])];
      const build = { version: "0.19.0", commit: "856b5252", artifact: null };
      const stt = {
        configured: "parakeet-v2",
        active: "parakeet-v2",
        default: "sensevoice-small",
        models: [
          { id: "sensevoice-small", label: "SenseVoice Small", description: "Small and fast, five languages", size_bytes: 240e6, status: "installed" },
          { id: "parakeet-v2", label: "Parakeet v2", description: "The best English", size_bytes: 660e6, status: "installed" },
          { id: "whisper-large-v3-turbo", label: "Whisper Large v3 Turbo", description: "Many languages", size_bytes: 1620e6, status: "downloading", downloaded: 680e6, total: 1620e6 },
        ],
      };
      const base = { sessions: [], protocol: 6, last_protocol: 6, build, last_build: build, host: null, created_at: ago(99999), leased: true, archived_bots: [], live_runs: 0, live_bot_runs: 0, services: [], tunnels: 0, keys: 1, arch: "arm64", labels: [], pubkey: null, machine_id: null, reconnect_epoch: 4, removed_at: null, stop_services: false, stt_model: null, stt, registered_at: ago(12 * 1440), last_seen_at: ago(0) };
      api.nodeDetails.set("office-mini", { ...base, name: "office-mini", os: "macos", bots: ["cos"], labels: ["desk"], live_bot_runs: 1 });
      for (const n of ["studio-linux", LONG]) api.nodeDetails.set(n, { ...base, name: n, os: "linux", bots: ["harbor", "atlas", "scout", ...(long ? helpers : [])], live_runs: 1, live_bot_runs: 1, services: ["shop-site", "stock-sync"], tunnels: 1, labels: long ? ["gpu", "room=the-one-at-the-end-of-the-corridor", ...Array.from({ length: 20 }, (_, i) => `label-${i + 1}`)] : ["gpu", "room=lab"], stop_services: long });
      api.nodeDetails.set("attic-pc", { ...base, name: "attic-pc", os: "windows", bots: [], live_runs: 2, last_seen_at: ago(2 * 1440 + 9), stt: null });
      const sample = (cpu: number, mem: number, disk: number) => ({ at: Math.floor(now / 1000), cpu_percent: cpu, cpu_cores: 8, cpu_used_cores: (cpu * 8) / 100, mem_used_bytes: (mem / 100) * 16 * GiB, mem_total_bytes: 16 * GiB, load1: 1, load5: 1, load15: 1, disk_free_bytes: (1 - disk / 100) * 500 * GiB, disk_total_bytes: 500 * GiB, disk_path: "/", runs: { task: { harbor: 1 }, bot: { harbor: 1 }, service: { harbor: 2 }, scheduled: {} }, node_version: "0.19.0 (856b5252)", cli_version: null, net_rx_bytes_per_second: null, net_tx_bytes_per_second: null });
      const series = (node: string, s: object) => api.nodeMetrics.set(node, { node, range: "1h", source: "raw", step_seconds: 60, from: 0, to: 0, now: 0, sample_seconds: 60, points: [], current: s, server_version: "0.19.0 (856b5252)" });
      series("office-mini", sample(23, 49, 40));
      series("studio-linux", sample(8, 31, 88));
      series(LONG, sample(71, 92, 88));
      api.nodeLogs.set("studio-linux", Array.from({ length: 200 }, (_, i) => `2026-03-01T09:${String(i % 60).padStart(2, "0")}:00Z INFO claimed run ${i + 1} and started its session in the folder of the bot it belongs to`));
      api.nodeLogs.set(LONG, api.nodeLogs.get("studio-linux"));
      const rt = (harness: string, name: string, more: object = {}) => ({ name, harness, state: "ok", pending: false, healthy: true, never_logged_in: false, last_failure: null, logins: [{ method: "api_key", label: "API key" }], login_providers: [], quota: null, in_use: 0, until: null, ...more });
      api.runtimesExtra = { managed: true, clis: {} };
      const all = [rt("claude-code", "claude-1"), rt("codex", "codex-1", { state: "needs_login", healthy: false }), ...(long ? Array.from({ length: 6 }, (_, i) => rt("codex", `codex-${i + 2}`, { display_name: `Shared account of the planning team, number ${i + 2}` })) : [])];
      for (const n of ["office-mini", "studio-linux", LONG]) api.nodeRuntimes.set(n, all);
      const at = { created_at: ago(9999), updated_at: ago(9) };
      for (const s of ["shop-site", "stock-sync"]) api.services.push({ name: s, bot: "harbor", home: "", enabled: true, status: { state: "running", restarts: 0, failures: 0 }, command: "true", restart: "always", node: big, ...at });
      const mac = api.nodeStt.get("mac");
      for (const n of ["office-mini", "studio-linux", LONG]) api.nodeStt.set(n, structuredClone(mac));
      // Chosen, and not there yet.
      Object.assign(api.nodeStt.get(LONG), { configured: "whisper-small", active: "whisper-small" });
      api.emit({ type: "topics_changed", seq: 1, topics: ["bots", "node", "runtimes", "services"] });
    },
    { theme: scheme, LONG, long },
  );
}

const pane = (page: Page) => page.getByTestId("nodes");
async function openNodes(page: Page) {
  await page.getByRole("button", { name: /^Profile: / }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByTestId("settings").getByRole("button", { name: "Nodes", exact: true }).click();
  await expect(pane(page).locator('[data-node="office-mini"]')).toBeVisible();
}

/** Nothing sticks out sideways, and each button and field is inside the pane. */
async function fits(page: Page) {
  const out = await pane(page).evaluate((pane) => {
    const box = pane.getBoundingClientRect();
    const wide = [...pane.querySelectorAll<HTMLElement>("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && !["hidden", "auto"].includes(getComputedStyle(e).overflowX) && getComputedStyle(e).display !== "inline" && !(e instanceof SVGElement) && !e.closest("[aria-hidden]"));
    const off = [...pane.querySelectorAll("button, input, textarea")].filter((e) => {
      const b = e.getBoundingClientRect();
      return b.width > 0 && (b.right > box.right + 1 || b.left < box.left - 1);
    });
    return [...wide, ...off].map((e) => `${e.tagName}.${e.className} ${e.textContent?.slice(0, 40)}`);
  });
  expect.soft(out).toEqual([]);
}

for (const scheme of ["dark", "light"] as const)
  for (const [size, width, height] of [
    ["usual", 1160, 830],
    ["smallest", 560, 480],
  ] as const) {
    const name = (what: string) => `nodes-${what}-${size}-${scheme}`;
    test(`${scheme}, ${size} window: the list, a node's pages and adding one`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height });
      const long = size === "smallest";
      const who = long ? LONG : "studio-linux";
      await setup(page, scheme, long);
      await openNodes(page);
      const nodes = pane(page);
      const heading = nodes.getByRole("heading", { level: 2 });
      const press = (label: string) => nodes.getByRole("button", { name: label, exact: true }).click();
      const cancel = () => page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
      const open = async (n: string) => {
        await nodes.locator(`li[data-node="${n}"] [data-control="node-open"]`).click();
        await expect(heading).toHaveText(n);
      };
      await expect(nodes.locator("li").first()).toContainText("1 run live");
      await fits(page);
      await shot(page, name("list"));
      if (long) {
        // The sections are one line, and the page has most of the window.
        const rail = page.getByRole("navigation", { name: "Settings sections" });
        expect((await rail.boundingBox())!.height).toBeLessThan(60);
        expect((await nodes.boundingBox())!.height / height).toBeGreaterThan(0.7);
        await expect(rail.getByRole("button", { name: "Nodes" })).toBeInViewport({ ratio: 1 });
      }
      await nodes.getByRole("switch", { name: "Run a node on this Mac" }).click();
      await shot(page, name("off"));
      await cancel();

      await open("office-mini");
      await expect(nodes.getByTestId("local-node")).toBeVisible();
      await fits(page);
      await shot(page, name("mac"));
      await nodes.getByTestId("local-node").scrollIntoViewIfNeeded();
      await shot(page, name("mac-below"));
      await press("Nodes");

      await open(who);
      await fits(page);
      await shot(page, name("page"));
      for (const part of ["bots", "runtimes", "services", "speech", "labels", "logs"]) {
        await nodes.locator(`[data-part="${part}"]`).click();
        await expect(heading).not.toHaveText(who);
        await fits(page);
        await shot(page, name(part));
        await press(who);
        await expect(heading).toHaveText(who);
      }
      await nodes.getByRole("button", { name: `More actions for ${who}` }).click();
      await expect(page.getByRole("menuitem", { name: "Remove…" })).toBeInViewport({ ratio: 1 });
      await shot(page, name("menu"));
      await page.getByRole("menuitem", { name: "Move bots…" }).click();
      await nodes.getByRole("combobox", { name: "Move to" }).click();
      await page.getByRole("option", { name: "office-mini" }).click();
      await nodes.getByRole("checkbox", { name: "End what they are running now" }).check();
      await expect(nodes.getByRole("button", { name: "Move…" })).toBeEnabled();
      await fits(page);
      await shot(page, name("move"));
      await press("Move…");
      await shot(page, name("move-ask"));
      await cancel();
      await press(who);
      await nodes.getByRole("button", { name: `More actions for ${who}` }).click();
      await page.getByRole("menuitem", { name: "Change key…" }).click();
      await fits(page);
      await press("Change key…");
      await shot(page, name("key-ask"));
      await page.getByRole("alertdialog").getByRole("button", { name: "Change key" }).click();
      await expect(nodes.getByTestId("node-key")).toBeVisible();
      await fits(page);
      await shot(page, name("key"));
      await press("Done");
      if (!long) {
        await press("Drain");
        await shot(page, name("drain"));
        await cancel();
      }
      await press("Nodes");
      await nodes.locator('li[data-node="attic-pc"]').getByRole("button", { name: "Remove attic-pc" }).click();
      await page.getByRole("checkbox", { name: "Remove it anyway" }).check();
      await shot(page, name("remove"));
      await cancel();

      await press("+ Add node");
      await nodes.getByRole("textbox", { name: "Name" }).fill("workshop");
      await fits(page);
      await press("Make a join code");
      await expect(nodes.getByTestId("join-command")).toBeVisible();
      await fits(page);
      await shot(page, name("add"));
      // A notice stays clear of the footer's buttons, and a newer one about the same thing takes its place.
      await press("Copy the command");
      const notice = await page.getByText("Command copied").boundingBox();
      const footer = await nodes.locator("footer").boundingBox();
      if (footer) expect(notice!.y + notice!.height).toBeLessThanOrEqual(footer.y);
      await shot(page, name("notice"));
      await press("Nodes");

      await page.evaluate(() => (window as unknown as { lab: { api: { setConn(c: unknown): void } } }).lab.api.setConn({ status: "offline" }));
      await expect(nodes.getByTestId("nodes-offline")).toBeVisible();
      await expect(page.getByTestId("settings-profile")).toContainText("Offline");
      await shot(page, name("offline"));
      await page.keyboard.press("Escape");
      // The dot in the top bar does not claim a server that is away.
      const pill = page.getByRole("button", { name: /^Profile: .*, offline$/ });
      await expect(pill.locator("[data-active]")).toHaveCount(0);
      await shot(page, name("offline-bar"));
    });
  }
