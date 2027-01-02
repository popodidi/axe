/**
 * Times the app on a running Android emulator against a real `axe server`, over
 * a network that is fast, slow, or gone for 3 s of every 5:
 *   AXE_BIN=<axe> node screens/timing.mjs <file.apk> [<out.json>]
 * A cold start into the list of bots, and a return to an open chat after AWAY
 * (minutes, "1,10"), ONLY (a pattern) picks some. Of each it writes when the
 * connection, the list and the open chat were there, when the last of what was
 * read came, when the picture stopped changing, and how much was asked and sent.
 * The wire is counted between the phone and the server, without TLS: a real
 * server adds a round trip for each new connection.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const [apk, out] = process.argv.slice(2);
const APP = process.env.APP ?? "io.axeos.mobile.edge";
const PHONE = 8787;
const SERVER = 8797;
/** What one run is watched for. */
const WATCH = Number(process.env.WATCH ?? 20_000);
/** Requests further apart than this are not of one burst. */
const GAP = 1_500;
const AWAY = (process.env.AWAY ?? "1,10").split(",").map(Number);
const ONLY = new RegExp(process.env.ONLY ?? "");
const COLD = Number(process.env.COLD ?? 3);

/** Round trip in ms, bytes a ms down and up, and how long it is gone of how long. */
const NETS = {
  normal: { rtt: 40, down: 2500, up: 1250 },
  slow: { rtt: 600, down: 50, up: 25 },
  dropping: { rtt: 40, down: 2500, up: 1250, gone: 3000, every: 5000 },
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const adb = (...a) => execFileSync("adb", a, { maxBuffer: 64 << 20 });
/** While the network carries something nothing here may block. */
const later = promisify(execFile);
const shell = (cmd) => adb("shell", cmd).toString();

// ---- The network between them.

let net = NETS.normal;
let t0 = Date.now();
let log = [];
let bytes = { down: 0, up: 0 };
let free = { down: 0, up: 0 };

/** When `n` bytes sent now are at the other end. */
function arrives(way, n) {
  let at = Math.max(Date.now() + net.rtt / 2, free[way]) + n / net[way];
  // It is gone right when the app starts or comes back.
  if (net.gone) at = (at - t0) % net.every < net.gone ? at + net.gone - ((at - t0) % net.every) : at;
  return (free[way] = at);
}

createServer((phone) => {
  const server = connect(SERVER, "127.0.0.1");
  let asked = null;
  const ready = sleep(net.rtt);
  const pipe = (from, to, way, seen) => {
    let line = ready;
    from.on("data", (all) => {
      for (let i = 0; i < all.length; i += 4096) {
        const part = all.subarray(i, i + 4096);
        line = line.then(async () => {
          await sleep(Math.max(0, arrives(way, part.length) - Date.now()));
          bytes[way] += part.length;
          seen(part);
          if (!to.destroyed) to.write(part);
        });
      }
    });
    from.on("end", () => (line = line.then(() => to.end())));
    from.on("close", () => (line = line.then(() => to.destroy())));
    from.on("error", () => to.destroy());
  };
  // A request counts from when the phone sends it, not from when it arrives.
  phone.on("data", (d) => {
    const m = /^(GET|POST|PUT|PATCH|DELETE) (\S+) HTTP/.exec(d.subarray(0, 2000).toString("latin1"));
    if (m) log.push((asked = { what: `${m[1]} ${m[2]}`, from: Date.now() - t0, to: null, bytes: 0 }));
  });
  pipe(phone, server, "up", () => {});
  pipe(server, phone, "down", (d) => {
    if (!asked) return;
    // Of the live connection the first words count.
    if (!asked.what.includes("/api/chat/ws") || asked.bytes < 200) asked.to = Date.now() - t0;
    asked.bytes += d.length;
  });
}).listen(PHONE, "127.0.0.1");

// ---- The server, with as much on it as somebody's who uses it every day.

const home = mkdtempSync(join(tmpdir(), "axe-timing-"));
const url = `http://127.0.0.1:${SERVER}`;
const env = { HOME: home, PATH: "/usr/bin:/bin", DO_NOT_TRACK: "1", AXE_SERVER: url };
const proc = spawn(process.env.AXE_BIN, ["server", "--no-auth", "--listen", `127.0.0.1:${SERVER}`], { env, stdio: "ignore" });
process.on("exit", () => {
  proc.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
});

async function ask(method, path, body) {
  const r = await fetch(url + path, { method, headers: { "x-axe-protocol": "2", authorization: "Bearer any", "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text.startsWith("{") ? JSON.parse(text) : text;
}

const WORDS = "the bookings of last week came in late and two of the invoices still wait for an answer from the school ".repeat(8);

async function seed() {
  for (let i = 0; i < 100; i++) {
    if (await ask("GET", "/healthz").catch(() => null)) break;
    await sleep(100);
  }
  const bots = ["harbor", "scout", "quill", "mason", "atlas", "piper", "reed", "ledger"];
  let main;
  for (const bot of bots) {
    execFileSync(process.env.AXE_BIN, ["bot", "add", bot], { env, stdio: "ignore" });
    const chat = await ask("POST", "/api/chats/pair", { with: bot });
    main = chat;
    for (let i = 0; i < (bot === "ledger" ? 150 : 10); i++)
      await ask("POST", `/api/chats/${chat.id}/messages`, { text: `${i}. ${WORDS.slice(0, 120 + ((i * 97) % 680))}`, actor: i < 50 && i % 2 ? `bot:${bot}` : "owner", client: "headless_cli", idempotency_key: `${bot}-${i}` });
  }
  for (let i = 0; i < 60; i++) execFileSync(process.env.AXE_BIN, ["task", "add", "--title", `Look at invoice ${i}`, "--owner", `bot:${bots[i % 8]}`, "--state", "blocked"], { env, stdio: "ignore" });
  for (const item of ["widget:axe.pulse", "widget:axe.fleet"]) await ask("POST", "/api/pins", { item }).catch(() => {});
  return main.id;
}

// ---- The phone.

/** The nodes of the screen whose text or id matches. */
function find(re) {
  shell("uiautomator dump /sdcard/ui.xml >/dev/null 2>&1");
  const xml = shell("cat /sdcard/ui.xml");
  return [...xml.matchAll(/<node [^>]*>/g)].map((m) => m[0]).filter((n) => re.test(`${/ text="([^"]*)"/.exec(n)?.[1]}|${/resource-id="([^"]*)"/.exec(n)?.[1]}|${/content-desc="([^"]*)"/.exec(n)?.[1]}`));
}
async function tap(re, ms = 30_000) {
  for (const end = Date.now() + ms; ; await sleep(300)) {
    const [hit] = find(re);
    if (hit) {
      const [x1, y1, x2, y2] = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(hit).slice(1).map(Number);
      return void shell(`input tap ${(x1 + x2) >> 1} ${(y1 + y2) >> 1}`);
    }
    if (Date.now() > end) throw new Error(`not on the screen: ${re}`);
  }
}

async function signIn() {
  adb("install", "-r", apk);
  adb("reverse", `tcp:${PHONE}`, `tcp:${PHONE}`);
  for (const s of ["animator_duration_scale", "transition_animation_scale", "window_animation_scale"]) shell(`settings put global ${s} 0`);
  shell(`pm clear ${APP}`);
  shell(`monkey -p ${APP} 1 >/dev/null 2>&1`);
  await tap(/Your own server|\|address\|/, 120_000);
  await tap(/\|address\|/);
  shell(`input text localhost:${PHONE}`);
  await tap(/\|key\|/);
  shell("input text any-key");
  shell("input keyevent 66");
  await tap(/\|allow-http\|/);
  await tap(/^Connect\||\|Connect$/);
  await tap(/\|chat-c\d+\|/, 60_000);
  await sleep(1500);
  shell("input keyevent 4");
  await sleep(3000);
}

/** The picture without the phone's own top line. */
async function picture() {
  const { stdout: raw } = await later("adb", ["exec-out", "screencap"], { maxBuffer: 64 << 20, encoding: "buffer" });
  return createHash("md5").update(raw.subarray(16 + 1080 * 4 * 140)).digest("hex");
}

/** Does `what` and watches what comes of it. */
async function watch(what) {
  log = [];
  bytes = { down: 0, up: 0 };
  free = { down: 0, up: 0 };
  t0 = Date.now();
  const began = t0;
  const acts = what();
  let last = "";
  let still = 0;
  while (Date.now() - began < WATCH) {
    const at = Date.now() - began;
    const now = await picture();
    if (now !== last) [last, still] = [now, at];
    await sleep(60);
  }
  await acts;
  const first = (re) => log.find((r) => re.test(r.what) && r.to !== null)?.to ?? null;
  const done = log.filter((r) => r.to !== null).sort((a, b) => a.from - b.from);
  let end = 0;
  for (const r of done) if (!end || r.from < end + GAP) end = Math.max(end, r.to);
  return { first: log[0]?.from ?? null, live: first(/chat\/ws/), list: first(/GET \/api\/chats(\?archived=\w+)?$/), chat: first(/messages\?/), all: end, still, requests: log.length, down: bytes.down, up: bytes.up, log };
}

const start = () => later("adb", ["shell", `am start -n $(cmd package resolve-activity --brief ${APP} | tail -1) >/dev/null`]);
const main = await seed();
await signIn();
const results = [];
async function run(name, on, act, prepare) {
  if (!ONLY.test(`${name} ${on}`)) return;
  net = NETS.normal;
  await prepare();
  net = NETS[on];
  const r = { name, net: on, ...(await watch(act)) };
  results.push(r);
  console.log([name, on, r.first, r.live, r.list, r.chat, r.all, r.still, r.requests, r.down, r.up].join("\t"));
  if (out) writeFileSync(out, JSON.stringify(results, null, 1));
}
console.log("run\tnetwork\tfirst\tlive\tlist\tchat\tall\tstill\trequests\tdown\tup");
for (const on of Object.keys(NETS)) {
  for (let i = 0; i < COLD; i++) await run("cold", on, start, async () => (shell(`am force-stop ${APP}`), sleep(1000)));
  for (const min of AWAY)
    await run(`back after ${min}`, on, start, async () => {
      await start();
      await sleep(2000);
      if (!find(/\|messages\||\|attach-button\|/).length) await tap(new RegExp(`\\|chat-c${main}\\|`));
      await sleep(5000);
      shell("input keyevent 3");
      await sleep(min * 60_000);
    });
  shell(`am force-stop ${APP}`);
}
process.exit(0);
