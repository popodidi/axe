// The packaged Axe.app with clean profiles. node rig/mac.mjs <Axe.app>
import { _electron as electron } from "playwright-core";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
setTimeout(() => { console.log("FAIL the driver did not end in 45 min"); process.exit(1); }, 45 * 60_000).unref();
import { check, far, finish, proxy, sleep, until } from "./net.mjs";
const APP = process.argv[2], AXE = join(APP, "Contents/Resources/bin/axe"), SHOTS = "shots";
mkdirSync(SHOTS, { recursive: true });
const clean = (l) => mkdtempSync(join(tmpdir(), `rig-${l}-`));
const config = (home, text) => { mkdirSync(join(home, ".config/axe"), { recursive: true }); writeFileSync(join(home, ".config/axe/config.toml"), text); };
let port = 18900;
/** A server somebody else runs: the app's own uploads and the server's are apart. */
async function server(label, endpoint) {
  const home = clean(`${label}-server`), url = `http://127.0.0.1:${++port}`;
  config(home, `[telemetry]\nendpoint = "${endpoint}"\n`);
  const log = openSync(join(home, "log"), "a");
  spawn(AXE, ["mono", "--listen", url.slice(7)], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: ["ignore", log, log] });
  await until("server", async () => (await fetch(`${url}/healthz`).catch(() => null))?.ok, 60_000);
  const api = async (m, p, b) => { const r = await fetch(url + p, { method: m, headers: { "content-type": "application/json" }, body: b && JSON.stringify(b) }); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${await r.text()}`); return r.json(); };
  const cli = spawnSync(AXE, ["bot", "add", "cos"], { env: { HOME: home, PATH: "/usr/bin:/bin", AXE_SERVER: url }, encoding: "utf8" });
  if (cli.status) throw new Error(cli.stderr);
  spawnSync(AXE, ["bot", "pause", "cos"], { env: { HOME: home, PATH: "/usr/bin:/bin", AXE_SERVER: url } });
  const chat = await api("POST", "/api/chats/pair", { with: "cos" });
  await api("POST", `/api/chats/${chat.id}/messages`, { text: "Hello, I am here.", client: "rig", actor: "bot:cos" });
  console.log("chat", JSON.stringify(await api("GET", `/api/chats/${chat.id}/messages`)).slice(0, 400));
  return url;
}
async function launch(label, { endpoint, url, env = {}, before } = {}) {
  const home = clean(label); before?.(home);
  if (endpoint) config(home, `[telemetry]\nendpoint = "${endpoint}"\n`);
  const app = await electron.launch({ executablePath: join(APP, "Contents/MacOS/Axe"), args: ["--use-mock-keychain"], env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: clean("tmp"), AXE_DESKTOP_USER_DATA: join(home, "user-data"), AXE_DESKTOP_SUPERVISOR: "none", AXE_DESKTOP_TEST_HOOKS: "1", ...(url && { AXE_SERVER: url, AXE_TOKEN_FILE: join(home, "no-token") }), ...env }, timeout: 60_000 });
  await app.evaluate(({ shell }) => { globalThis.__opened = []; shell.openExternal = async (u) => void globalThis.__opened.push(u); });
  const page = await app.firstWindow();
  const shot = (n) => page.screenshot({ path: join(SHOTS, `${label}-${n}.png`) }).catch(() => {});
  return { label, home, app, page, shot, status: () => spawnSync(AXE, ["telemetry", "status"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout };
}
/** Hosted Macs leave a new window behind others: it then draws nothing, and no click lands. */
const front = (a) => a.app.evaluate(({ app, BrowserWindow }) => { app.focus({ steal: true }); for (const w of BrowserWindow.getAllWindows()) if (w.isVisible()) { w.show(); w.moveTop(); } return BrowserWindow.getAllWindows().map((w) => [w.isVisible(), w.isFocused(), w.isMinimized()].join()).join(" "); }).catch(String);
const seen = (a) => a.page.evaluate(async () => ({ visible: document.visibilityState, focus: document.hasFocus(), frame: await Promise.race([new Promise((r) => requestAnimationFrame(() => r(true))), new Promise((r) => setTimeout(() => r(false), 1000))]), text: document.body.innerText.slice(0, 700) })).catch(String);
const facts = async (a) => {
  console.log(a.label, "state", JSON.stringify(await a.page.evaluate(() => window.axe.privacy.state()).catch(String)));
  console.log(spawnSync("sh", ["-c", `ls -laR "${a.home}/.local/state/axe" | head -60; cd "${a.home}/.local/state/axe/telemetry" && for f in *.json send/*/state.json; do echo "== $f"; head -c 600 "$f"; echo; done`], { encoding: "utf8" }).stdout);
  for (const env of [{ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: a.home }, process.env]) { const t = Date.now(), r = spawnSync(env.SHELL ?? "/bin/zsh", ["-ilc", "printf 'M%sM' \"$DO_NOT_TRACK\""], { env, encoding: "utf8", timeout: 20_000 }); console.log("login shell", Date.now() - t, "ms", JSON.stringify([r.status, r.signal, r.stdout, r.stderr].map((x) => String(x).slice(0, 400)))); }
};
/** Not now, wherever the offer is, until it is gone; then the question. */
async function question(a) {
  let clicked = 0, clear = 0;
  await until("offer", async () => {
    await front(a);
    for (const p of a.app.windows()) { const b = p.getByTestId("notify-offer").getByRole("button", { name: "Not now" }); if (await b.isVisible().catch(() => false)) { clear = 0; await b.click({ timeout: 2000 }).then(() => clicked++, (e) => console.log(a.label, String(e).slice(0, 300))); return false; } }
    return ++clear > (clicked ? 2 : 15);
  }, 60_000).catch(() => console.log(`${a.label}: the notifications offer stays`));
  const q = a.page.getByTestId("usage-question"); await facts(a);
  await until("question", () => q.isVisible().catch(() => false), 90_000).catch(async (e) => { console.log(a.label, await front(a), JSON.stringify(await seen(a))); await facts(a); spawnSync("screencapture", ["-x", join(SHOTS, `${a.label}-screen.png`)]); await a.shot("no-question"); throw e; });
  return a.page.getByRole("dialog").filter({ has: q });
}
const sent = async (a, server) => {
  const sh = (c) => spawnSync("sh", ["-c", c], { encoding: "utf8" }).stdout;
  console.log(new Date().toISOString(), a.label, "app answers:", await Promise.race([a.app.evaluate(({ app }) => app.getVersion()).catch(String), sleep(5000).then(() => "no")]), "connection:", await Promise.race([a.page.evaluate(() => window.axe.connection?.state?.() ?? document.body.innerText.slice(0, 80)).catch(String), sleep(5000).then(() => "no")]));
  console.log(sh(`cd "${a.home}/.local/state/axe/telemetry"; ls -la . send/desktop; cat choices.json; echo; sed 's/"secret":"[^"]*",//' send/desktop/state.json; echo; cut -c1-160 desktop-1-*.jsonl | tail -8`));
  console.log(sh(`cd "$(ls -d ${tmpdir()}/rig-${server}-* | tail -1)"; ls -la .local/state/axe/telemetry/send/mono; tail -5 log`));
};
/** Closes the app, or ends it when it does not. */
const close = async (a) => { const t = Date.now(), ok = await Promise.race([a.app.close().then(() => true, () => true), sleep(20_000).then(() => false)]); if (!ok) a.app.process().kill("SIGKILL"); console.log(a.label, ok ? "closed" : "had to be killed", Date.now() - t, "ms"); };
const answered = (f) => until("answers", () => f.posts().every((p) => p.status), 30_000).catch(() => {});
const print = (f) => { for (const g of f.got) console.log(JSON.stringify({ ...g, at: new Date(g.at).toISOString() })); };
const updates = (f) => f.got.filter((g) => g.url.startsWith("/v1/updates"));

// Yes: needs up to an hour for Usage, so it starts first and runs beside the rest.
const theirs = await far("server"), url = await server("shared", theirs.url);
const yes = await far("yes"), y = await launch("yes", { endpoint: yes.url, url });
const dy = await question(y);
check("yes: before the notice only update checks", yes.posts().length === 0 && updates(yes).length > 0, JSON.stringify(yes.got.map((g) => g.url)));
await y.shot("question"); await dy.getByRole("button", { name: "Share usage" }).click();
const usageBegan = Date.now();

const only = async (label, body) => { try { await Promise.race([body(), sleep(12 * 60_000).then(() => { throw new Error("no end after 12 min"); })]); } catch (e) { check(label, false, String(e).slice(0, 400)); } };
await only("usage soon", async () => {
  // Yes two hours ago, and a finished hour in the log: it goes out at the first moment of the hour that is allowed.
  const f = await far("soon"), s = await far("soon-server"), u = await server("soon", s.url), now = Math.floor(Date.now() / 1000), hour = Math.floor(now / 3600) * 3600;
  const a = await launch("soon", { endpoint: f.url, url: u, before: (home) => {
    const dir = join(home, ".local/state/axe/telemetry"); mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "choices.json"), JSON.stringify({ notice_at: now - 10800, usage: true, usage_at: now - 10800, asked: [now - 10800], wording: 1 }));
    writeFileSync(join(dir, `desktop-1-${new Date((hour - 3600) * 1000).toISOString().slice(0, 10).replaceAll("-", "")}-1.jsonl`), JSON.stringify({ at: hour - 3600, run: "0123456789abcdef", event: "ipc", channel: "send-message", outcome: "ok", count: 4, ms: 12.3, max_ms: 4 }) + "\n");
  } });
  await a.app.evaluate(() => { const r = Math.random; Math.random = () => 0; globalThis.__random = () => (Math.random = r); });
  await until("Usage", () => s.posts().some((p) => p.level === "usage" && p.app === "desktop"), 360_000).catch((e) => console.log(String(e)));
  await answered(s); await a.app.evaluate(() => void globalThis.__random());
  print(f); print(s); await sent(a, "soon-server");
  check("after a yes: the app's Usage of a finished hour, through its server, stored; Basic from the app", f.levels().join() === "basic" && s.posts().some((p) => p.level === "usage" && p.app === "desktop" && p.status === 200));
  await close(a);
});
await only("first run", async () => {
  const f = await far("first run"), a = await launch("first", { endpoint: f.url });
  await until("the first screen", async () => { await front(a); return a.page.getByRole("heading", { name: "Welcome to Axe" }).isVisible().catch(() => false); }, 60_000).catch(async (e) => { console.log(JSON.stringify(await seen(a))); await a.shot("none"); throw e; });
  await sleep(170_000); await a.shot("welcome"); print(f);
  check("a new profile at the first screen, no notice yet: only update checks, for 170 s", f.posts().length === 0 && updates(f).length > 0);
  await close(a);
});
await only("no", async () => {
  const f = await far("no"), a = await launch("no", { endpoint: f.url, url });
  const d = await question(a);
  check("no: before the notice only update checks", f.posts().length === 0);
  await d.getByRole("button", { name: "No thanks" }).click();
  await until("Basic", () => f.posts().length > 0, 180_000);
  await sleep(20_000); print(f); console.log(a.status());
  check("no: Basic goes out after the notice, stored, and never Usage", f.levels().join() === "basic" && f.posts().every((p) => p.status === 200));
  check("the no is told", f.posts().some((p) => Object.keys(p.events).includes("usage_question:no")));
  await a.page.getByRole("button", { name: /^Profile: / }).click();
  await a.page.getByRole("menuitem", { name: "Settings" }).click();
  await a.page.getByRole("button", { name: "Privacy", exact: true }).click();
  await a.page.getByRole("button", { name: /See what is sent/ }).click();
  const [link] = await a.app.evaluate(() => globalThis.__opened);
  check("See what is sent opens the tag of this version", link === `https://github.com/popodidi/axe/tree/v${await a.app.evaluate(({ app }) => app.getVersion())}/telemetry`, link);
  await a.shot("privacy"); await close(a);
});
await only("off", async () => {
  const f = await far("off"), a = await launch("off", { endpoint: f.url, url });
  const d = await question(a);
  await d.getByRole("button", { name: "Change" }).click();
  const sw = a.page.getByRole("switch", { name: "Version check and crash reports" });
  await sw.waitFor(); await sw.click(); await sleep(170_000); await a.shot("off"); print(f); console.log(a.status());
  check("switched off in the window: only update checks, for 170 s", f.posts().length === 0 && updates(f).length > 0);
  await close(a);
});
await only("dnt", async () => {
  const f = await far("dnt"), a = await launch("dnt", { endpoint: f.url, url, env: { DO_NOT_TRACK: "1" } });
  await sleep(170_000); await a.shot("dnt"); print(f);
  check("DO_NOT_TRACK=1: no question, only update checks, for 170 s", f.posts().length === 0 && updates(f).length > 0 && !(await a.page.getByTestId("usage-question").isVisible()));
  await close(a);
});
await only("real", async () => {
  const p = await proxy(), a = await launch("real", { url, env: { HTTPS_PROXY: p.url, NO_PROXY: "127.0.0.1" } });
  await (await question(a)).getByRole("button", { name: "No thanks" }).click();
  await until("last sent", () => /Last sent: 2/.test(a.status()), 180_000, 3000);
  console.log(a.status(), [...new Set(p.asked.map((x) => x.host))]);
  check("without any config Axe.app sends to telemetry.axe-os.io, and it is confirmed", p.asked.some((x) => x.host === "telemetry.axe-os.io:443"));
  await close(a);
});
 await sent(y, "shared-server"); console.log("== yes, the app itself"); print(yes); console.log("== through its server"); print(theirs);
check("yes: Basic from the app itself", yes.levels().join() === "basic" && yes.posts().every((p) => p.status === 200));
check("the yes is told", yes.posts().some((p) => Object.keys(p.events).includes("usage_question:yes")));
check("the server, never asked, sends no Usage of its own", !theirs.posts().some((p) => p.level === "usage" && p.app !== "desktop"));
await close(y);
finish();
