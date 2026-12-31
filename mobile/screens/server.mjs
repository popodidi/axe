/** The tests' made-up server (src/test/fake-server.ts) on a real port, for the app on an emulator or simulator. */
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { listen } from "../../packages/client-core/breakout/listener.mjs";
import { chat, FakeServer, message, NOW } from "../src/test/fake-server.ts";
import { addTiles, addWidgets, TILES } from "./widgets/index.mjs";
import { attempted } from "./said.mjs";

const PORT = Number(process.env.PORT ?? 8787);
const fake = new FakeServer();
fake.origin = `http://localhost:${PORT}`;
fake.chats.push(
  chat(5, ["quill"], 125, { thread_summary: { total: 3, unread: 0, working: 0 } }),
  chat(6, ["mason"], 1500),
  chat(22, ["harbor"], 64, { kind: "thread", title: "Calendar sync bug", parent_chat_id: 2, root_message_id: 202, unread: 1 }),
);
fake.bots.push("quill", "mason");
fake.messages = [
  message(101, 1, "owner", "How did December go?"),
  message(
    102,
    1,
    "bot:ledger",
    "December in one table:\n\n| Week | Bookings | Paid |\n|---|---:|---:|\n| 1 | 412 | 398 |\n| 2 | 530 | 517 |\n| 3 | 318 | 318 |\n\n1. The [full sheet](https://example.com/december) has every school.\n2. Three invoices are late:\n   - Northfield\n   - Oak Lane\n\n> Send a reminder on Monday, as we agreed.\n\nRun `ledger close 2026-12` when you agree.",
  ),
  message(200, 2, "owner", "Why was checkout slow?"),
  message(201, 2, "bot:harbor", "Checkout is back to **0.3 s**. One question was missing an index.", { thread: { chat_id: 21, reply_count: 3, last_at: new Date(NOW - 6 * 60_000).toISOString(), unread: 0 } }),
  message(202, 2, "bot:harbor", "The calendar feed skips the last day of a month."),
  message(208, 21, "owner", "Is it safe while it builds?"),
  message(209, 21, "bot:harbor", "Yes. It builds in the background and bookings keep working. On the copy it took four minutes."),
  message(211, 22, "bot:harbor", "Found it: the feed ends at midnight."),
  message(212, 21, "owner", "Good. Put it on staging first."),
];

// Where the break-out widget tries to get to, as this phone reaches it, and
// what each copy says of its attempts (breakout.yaml): held.mjs asks for both.
const said = {};
const OUT = Number(process.env.OUT_PORT ?? 8788);
const near = process.env.OUT_HOST ?? "127.0.0.1";
// An emulator reaches this machine's own localhost at 10.0.2.2.
const at = near === "10.0.2.2" ? "127.0.0.1" : near;
const outside = await listen(OUT, at);
addWidgets(fake, { beacon: `http://${near}:${OUT}`, udp: `${near}:${OUT}` });
fake.messages.push(message(213, 2, "bot:harbor", "How full the calendar is, live: widget:calendar-load", { refs: [{ kind: "widget", id: "calendar-load" }] }));

const GIB = 2 ** 30;
fake.nodes = [
  { name: "office-mini", state: "active", connected: true },
  { name: "old-laptop", state: "active", connected: false },
];
fake.loads["office-mini"] = {
  cpu_percent: 26,
  cpu_cores: 8,
  cpu_used_cores: 2.1,
  mem_used_bytes: 21 * GIB,
  mem_total_bytes: 32 * GIB,
  disk_free_bytes: 60 * GIB,
  disk_total_bytes: 500 * GIB,
  runs: { task: { "bot:harbor": 1 }, bot: { harbor: 1 }, service: {}, scheduled: {} },
  node_version: "0.18.0",
};
fake.runtimes = [
  { name: "claude-1", harness: "claude-code", state: "ok", healthy: true },
  { name: "codex-1", harness: "codex", state: "needs_login", last_failure: { message: "The sign-in ran out" } },
];

fake.about.harbor.allowed_nodes = ["office-mini"];
fake.about.ledger = { agent: "claude-1", allowed_nodes: ["office-mini"] };

const PINS = [
  { item: "widget:axe.pulse", size: "wide" },
  { item: "widget:axe.fleet", size: "small" },
  { item: "doc:ops/slow-checkout.md", size: "small" },
];
fake.pins = PINS;

/** What a walk changes on the server while the app looks on (scene.js). */
const SCENES = {
  pins: () => fake.setPins(PINS),
  tiles: () => {
    addTiles(fake);
    fake.touch("docs");
    fake.setPins(TILES);
  },
  bots: () => {
    fake.bots.push("atlas", "cedar", "porter", "willow");
    fake.touch("bots");
  },
  fuller: () => {
    const doc = fake.docs["widgets/storage/glance.json"];
    doc.content = doc.content.replace('"percent":72', '"percent":81');
    fake.touch("docs");
  },
};

// The sample data has one fixed moment as its present: move every time to now.
const started = Date.now();
for (const r of fake.routines) r.next_at += (started - NOW) / 1000;
const today = (json) => json.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (at) => new Date(Date.parse(at) - NOW + started).toISOString());

const http = createServer(async (req, res) => {
  if (req.url === "/heard") {
    const heard = [...outside.heard];
    // One of its own shows that it hears.
    await (await fetch(`http://${at}:${OUT}/seen`)).text();
    return void res.end(JSON.stringify({ heard, hears: outside.heard.includes("GET /seen") }));
  }
  if (req.url === "/said") return void res.end(JSON.stringify(said));
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url.startsWith("/scene/")) {
    SCENES[req.url.slice("/scene/".length)]();
    return void res.end();
  }
  if (req.url.startsWith("/said/")) {
    const all = await attempted(body);
    if (!all) return void res.writeHead(400).end(console.error(`not a report of the break-out widget: ${body.slice(0, 200)}`));
    said[req.url.slice("/said/".length)] = all;
    return void res.end();
  }
  const r = await fake.answer(fake.origin + req.url, { method: req.method, headers: req.headers, body });
  if (r.body) {
    const { value } = await r.body.getReader().read();
    return void res.writeHead(r.status, { "content-type": "application/octet-stream" }).end(value);
  }
  res.writeHead(r.status, { "content-type": "application/json" });
  res.end(today(await r.text()));
});
new WebSocketServer({ server: http, verifyClient: ({ req }) => req.headers.authorization === `Bearer ${fake.key}` }).on("connection", (ws, req) => {
  const peer = { readyState: 1, onmessage: (e) => ws.send(today(e.data)) };
  ws.on("close", () => (peer.readyState = 3));
  fake.sockets.push({ url: req.url, headers: req.headers, ws: peer });
  for (const frame of fake.greeting(req.url)) peer.onmessage({ data: JSON.stringify(frame) });
});
http.listen(PORT, () => console.log(`made-up server on ${fake.origin}, key ${fake.key}`));
