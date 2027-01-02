/** The tests' made-up server (src/test/server.ts) on a real port, for the app on an emulator or simulator. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { listen } from "../../packages/client-core/breakout/listener.mjs";
import { pictureKind } from "../src/photo.ts";
import { NOW, Server } from "../src/test/server.ts";
import { at as atMinutes } from "../src/test/things.ts";
import { picture } from "./photos.mjs";
import { addTiles, addWidgets, TILES } from "./widgets/index.mjs";
import { attempted } from "./said.mjs";

const PORT = Number(process.env.PORT ?? 8787);

/**
 * What the pictures show was said. Home lists what is unread first, the newest on
 * top: ledger, scout, harbor for its unread thread. The walks look for them there.
 */
function past(s) {
  s.at(9999);
  for (const bot of ["ledger", "harbor", "scout"]) s.makes("owner", bot);
  s.makes("bot:harbor", "scout");
  for (const bot of ["quill", "mason"]) s.makes("owner", bot);
  for (const [id, chat, title] of [[7, 5, "Winter newsletter"], [8, 6, "New door signs"]]) {
    s.thread(chat, s.says("owner", chat, title).id, id);
    s.says("owner", id, "Ready for print.");
    s.archive(id);
  }
  s.at(1500);
  s.says("bot:mason", 6, "The door of room 3 closes again.");
  ["Spring newsletter", "Notes for new teachers", "The page about prices"].forEach((title, i) => {
    s.at(140 - i * 5);
    s.thread(5, s.says("bot:quill", 5, title).id, 11 + i);
    s.says("bot:quill", 11 + i, "The draft is ready to read.");
    s.reads(11 + i);
  });
  s.reads(5, 6);
  s.at(65);
  const feed = s.says("bot:harbor", 2, "The calendar feed skips the last day of a month.", { id: 90 });
  s.thread(2, feed.id, 20, { title: "Calendar sync bug" });
  s.at(64);
  s.says("bot:harbor", 20, "Found it: the feed ends at midnight.");
  s.at(36);
  s.says("bot:harbor", 4, "The calendar is back.");
  s.rest();
  s.at(20);
  s.says("owner", 2, "Why was checkout slow?", { id: 200 });
  s.run("harbor", 2);
  s.says("bot:harbor", 2, "Checkout is back to **0.3 s**. One question was missing an index.", {
    refs: [
      { kind: "doc", id: "ops/slow-checkout.md" },
      { kind: "task", id: "420" },
      { kind: "task", id: "418" },
      { kind: "task", id: "419" },
    ],
  });
  s.at(17);
  s.says("bot:harbor", 2, "How full the calendar is, live: widget:calendar-load", { refs: [{ kind: "widget", id: "calendar-load" }] });
  s.reads(2);
  s.at(8);
  s.thread(2, 201, 21, { title: "Slow **checkout**" });
  s.says("owner", 21, "Is it safe while it builds?");
  s.says("bot:harbor", 21, "Yes. It builds in the background and bookings keep working. On the copy it took four minutes.");
  s.at(6);
  s.says("owner", 21, "Good. Put it on staging first.");
  s.run("harbor", 21);
  s.at(5);
  s.says("bot:scout", 3, "Nobody complained today.");
  s.at(4);
  s.says("owner", 1, "How did December go?");
  s.says(
    "bot:ledger",
    1,
    "December in one table:\n\n| Week | Bookings | Paid |\n|---|---:|---:|\n| 1 | 412 | 398 |\n| 2 | 530 | 517 |\n| 3 | 318 | 318 |\n\n1. The [full sheet](https://example.com/december) has every school.\n2. Three invoices are late:\n   - Northfield\n   - Oak Lane\n\n> Send a reminder on Monday, as we agreed.\n\nRun `ledger close 2026-12` when you agree.",
  );
  s.at(3);
  s.says("bot:ledger", 1, "Follow-up tracked in task:421 and linked below:", {
    refs: [
      { kind: "doc", id: "ops/slow-checkout.md" },
      { kind: "task", id: "420" },
      { kind: "task", id: "418" },
      { kind: "task", id: "422" },
      { kind: "task", id: "419" },
      { kind: "task", id: "421" },
    ],
  });
}

// The sample data has one fixed moment as its present: move every time to now.
const started = Date.now();
const fake = new Server(past, () => NOW + Date.now() - started);
const today = (json) => json.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (at) => new Date(Date.parse(at) - NOW + started).toISOString());
fake.origin = `http://localhost:${PORT}`;
fake.bots.push("quill", "mason");
fake.refs["task:419"] = { title: "Group bookings rate check", state: "escalated" };
fake.refs["task:420"] = { title: "Add bookings date index", state: "done" };
fake.refs["task:421"] = { title: "Send Monday invoice reminders", state: "pending" };
fake.refs["task:422"] = { title: "Wait for school invoice reply", state: "blocked" };

// Where the break-out widget tries to get to, as this phone reaches it, and
// what each copy says of its attempts (breakout.yaml): held.mjs asks for both.
const said = {};
const OUT = Number(process.env.OUT_PORT ?? 8788);
const near = process.env.OUT_HOST ?? "127.0.0.1";
// An emulator reaches this machine's own localhost at 10.0.2.2.
const at = near === "10.0.2.2" ? "127.0.0.1" : near;
const outside = await listen(OUT, at);
addWidgets(fake, { beacon: `http://${near}:${OUT}`, udp: `${near}:${OUT}` });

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
  {
    name: "claude-1", harness: "claude-code", state: "ok", healthy: true,
    quota: { window: "seven_day", utilization: 0.42 },
    model_limits: [
      { model: "Opus", utilization: 1, held: true, resets_at: Math.floor(started / 1000) + 7200 },
      { model: "Sonnet", utilization: 0.32, held: false },
    ],
  },
  { name: "codex-1", harness: "codex", state: "needs_login", last_failure: { message: "The sign-in ran out" } },
];

fake.services = [
  { name: "payments", bot: "harbor", enabled: true, node: "office-mini", kind: "daemon", labels: ["billing"], status: { state: "crash-looping", restarts: 3, failures: 3, last_exit: "exit code 1", last_error: "The card provider did not answer" } },
  { name: "booking-calendar", bot: "harbor", enabled: true, node: "office-mini", status: { state: "running", restarts: 0, failures: 0 } },
];
fake.serviceLogs["payments"] = [
  "2026-12-28T09:35:00Z ERROR The card provider did not answer",
  "2026-12-28T09:22:00Z ERROR Connection timed out after 30s",
  "2026-12-28T09:10:00Z ERROR Stopped with code 1 during a refund",
  "2026-12-28T09:05:00Z INFO Listening on :8080",
].join("\n");
fake.routineTasks[5] = [
  { id: 1, task_id: 418, title: "Speed up the booking calendar", state: "done", created_at: atMinutes(900), scheduled_at: null },
];
fake.events.push({
  id: 3,
  task_id: 419,
  at: atMinutes(4),
  actor: "agent",
  kind: "note",
  body: "blocked: Should schools that already booked keep the old price?",
});

const mkEv = (id, partial) => ({
  id,
  principal: "owner",
  origin_channel: "",
  source_ref: "",
  severity: "normal",
  data: {},
  read_at: null,
  archived_at: null,
  ...partial,
});

function defaultInbox() {
  return [
    {
      group: "task:419",
      kind: "task",
      name: "Group bookings",
      state: "escalated",
      waiting: true,
      new: 1,
      failures: 0,
      more: false,
      events: [
        mkEv(901, {
          kind: "task.escalated",
          source_ref: "task:419",
          title: "Group bookings",
          body: "Should schools that already booked keep the old price?",
          data: { question: "Should schools that already booked keep the old price?" },
          created_at: atMinutes(4),
        }),
      ],
    },
    {
      group: "service:payments",
      kind: "service",
      name: "payments",
      state: "failed",
      waiting: false,
      new: 3,
      failures: 3,
      more: false,
      events: [
        mkEv(890, { kind: "service.failed", source_ref: "service:payments", title: "Failed", body: "The card provider did not answer", created_at: atMinutes(6) }),
        mkEv(889, { kind: "service.failed", source_ref: "service:payments", title: "Failed", body: "Connection timed out after 30s", created_at: atMinutes(19) }),
        mkEv(888, { kind: "service.stopped", source_ref: "service:payments", title: "Stopped", body: "Stopped with code 1 during a refund", created_at: atMinutes(31) }),
      ],
    },
    {
      group: "chat:20",
      kind: "thread",
      name: "Calendar sync bug",
      state: null,
      waiting: false,
      new: 2,
      failures: 0,
      more: false,
      events: [
        mkEv(880, {
          kind: "chat.message",
          source_ref: "chat:20",
          title: "Calendar sync bug",
          body: "I can fix it before the evening check. Shall I?",
          data: { chat_id: 20, parent_chat_id: 2, message_id: 91, sender: "bot:harbor" },
          created_at: atMinutes(12),
        }),
        mkEv(879, {
          kind: "chat.message",
          source_ref: "chat:20",
          title: "Calendar sync bug",
          body: "Found it: the feed ends at midnight.",
          data: { chat_id: 20, parent_chat_id: 2, message_id: 90, sender: "bot:harbor" },
          created_at: atMinutes(18),
        }),
      ],
    },
    {
      group: "chat:1",
      kind: "chat",
      name: "ledger",
      state: null,
      waiting: false,
      new: 1,
      failures: 0,
      more: false,
      events: [
        mkEv(870, {
          kind: "chat.message",
          source_ref: "chat:1",
          title: "ledger",
          body: "November is matched. One printer invoice still needs an account.",
          data: { chat_id: 1, message_id: 1, sender: "bot:ledger" },
          created_at: atMinutes(46),
        }),
      ],
    },
    {
      group: "runtime:office-mini:codex-1",
      kind: "runtime",
      name: "codex-1",
      state: "needs_login",
      waiting: true,
      new: 1,
      failures: 0,
      more: false,
      events: [
        mkEv(860, {
          kind: "server.runtime",
          source_ref: "runtime:office-mini:codex-1",
          title: "codex-1 needs a login",
          body: "harbor and scout wait for it",
          created_at: atMinutes(60),
        }),
      ],
    },
    {
      group: "task:418",
      kind: "task",
      name: "Speed up the booking calendar",
      state: "done",
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        mkEv(850, {
          kind: "task.done",
          source_ref: "task:418",
          title: "Speed up the booking calendar",
          body: "The calendar opens in 0.3 s",
          created_at: atMinutes(120),
          read_at: atMinutes(90),
        }),
      ],
    },
    {
      group: "routine:5",
      kind: "routine",
      name: "evening-check",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        mkEv(840, {
          kind: "routine.failed",
          source_ref: "routine:5",
          title: "evening-check",
          body: "The stock sheet was locked",
          data: { task_id: 418, bot: "harbor" },
          created_at: atMinutes(900),
          read_at: atMinutes(800),
        }),
      ],
    },
    {
      group: "node:office-mini",
      kind: "node",
      name: "office-mini",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        mkEv(830, {
          kind: "server.node",
          source_ref: "node:office-mini",
          title: "office-mini is back online",
          body: "It was away for 14 minutes",
          created_at: atMinutes(1440),
          read_at: atMinutes(1400),
        }),
      ],
    },
    {
      group: "server",
      kind: "server",
      name: "Server",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        mkEv(820, {
          kind: "server.notice",
          source_ref: "server",
          title: "Maintenance window",
          body: "Backup finished cleanly. See task:418 for details.",
          created_at: atMinutes(1500),
          read_at: atMinutes(1490),
        }),
      ],
    },
  ];
}
function defaultArchivedInbox() {
  return [
    {
      group: "task:412",
      kind: "task",
      name: "Renew the web certificate",
      state: "done",
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        mkEv(701, {
          kind: "task.done",
          source_ref: "task:412",
          title: "Renew the web certificate",
          body: "Good until March 2027",
          created_at: atMinutes(2880),
          read_at: atMinutes(2800),
          archived_at: atMinutes(2700),
        }),
      ],
    },
    {
      group: "service:mail-sync",
      kind: "service",
      name: "mail-sync",
      state: "running",
      waiting: false,
      new: 0,
      failures: 1,
      more: false,
      events: [
        mkEv(702, {
          kind: "service.failed",
          source_ref: "service:mail-sync",
          title: "Failed",
          body: "It was down for 2 minutes",
          created_at: atMinutes(4320),
          read_at: atMinutes(4200),
          archived_at: atMinutes(4100),
        }),
      ],
    },
    {
      group: "routine:9",
      kind: "routine",
      name: "Monday report",
      state: null,
      waiting: false,
      new: 0,
      failures: 0,
      more: false,
      events: [
        mkEv(703, {
          kind: "routine.failed",
          source_ref: "routine:9",
          title: "Failed",
          body: "One sheet was missing",
          created_at: atMinutes(5760),
          read_at: atMinutes(5700),
          archived_at: atMinutes(5600),
        }),
      ],
    },
  ];
}
fake.inbox = defaultInbox();
fake.archivedInbox = defaultArchivedInbox();

fake.about.harbor.allowed_nodes = ["office-mini"];
fake.about.ledger = { agent: "claude-1", allowed_nodes: ["office-mini"] };

const PINS = [
  { item: "widget:axe.pulse", size: "wide" },
  { item: "widget:axe.fleet", size: "small" },
  { item: "doc:ops/slow-checkout.md", size: "small" },
];
fake.pins = PINS;

/** What a walk changes on the server while the app looks on (scene.js). */
const uploads = (answer) => (fake.wait = (url) => (url.endsWith("/api/blobs") ? answer() : undefined));
let go = () => {};
let oldApp = false;
const SCENES = {
  // Uploads stand still, then all of them fail, then they arrive again.
  "uploads-wait": () => uploads(() => new Promise((_, no) => (go = no))),
  "uploads-fail": () => {
    uploads(() => Promise.reject(new Error("held")));
    go(new Error("held"));
  },
  "uploads-work": () => (fake.wait = undefined),
  "bot-photo": () => {
    const img = picture([[120, 180, 220], [250, 225, 190], [255, 244, 210], [126, 160, 140], [84, 126, 104], [48, 88, 72]]);
    const imgSha = createHash("sha256").update(img).digest("hex");
    const csv = Buffer.from("Week,Bookings\n1,412\n2,530\n");
    const csvSha = createHash("sha256").update(csv).digest("hex");
    fake.blobs[imgSha] = img;
    fake.blobs[csvSha] = csv;
    fake.post("bot:ledger", 1, "Here is the morning view and the full sheet.", {
      attachments: [
        { sha256: imgSha, name: "morning-view.png", mime: "image/png", size: img.length },
        { sha256: csvSha, name: "december-bookings-summary-2026.csv", mime: "text/csv", size: csv.length },
      ],
    });
  },
  pins: () => fake.setPins(PINS),
  "empty-pins": () => fake.setPins([]),
  overviews: () => fake.setPins([
    { item: "widget:axe.cost", size: "wide" },
    { item: "widget:axe.goals", size: "small" },
    { item: "widget:axe.attention", size: "small" },
  ]),
  tiles: () => {
    addTiles(fake);
    fake.touch("docs");
    fake.setPins(TILES);
  },
  fuller: () => {
    const doc = fake.docs["widgets/storage/glance.json"];
    doc.content = doc.content.replace('"percent":72', '"percent":81');
    fake.touch("docs");
  },
  "sync-drop": () => {
    oldApp = false;
    fake.up = false;
    fake.drop();
  },
  "sync-up": () => {
    oldApp = false;
    fake.up = true;
  },
  "sync-old-app": () => {
    oldApp = true;
    fake.up = true;
    fake.drop();
  },
  "inbox-reset": () => {
    fake.archivedInbox = defaultArchivedInbox();
    fake.setInbox(defaultInbox());
  },
  "inbox-empty": () => fake.setInbox([]),
  "inbox-live": () =>
    fake.setInbox([
      {
        group: "service:search",
        kind: "service",
        name: "search",
        state: "failed",
        waiting: false,
        new: 1,
        failures: 1,
        more: false,
        events: [mkEv(999, { kind: "service.failed", source_ref: "service:search", title: "Failed", body: "Index disk full", created_at: atMinutes(1) })],
      },
      ...defaultInbox(),
    ]),
  "inbox-40": () =>
    fake.setInbox([
      {
        group: "service:mail",
        kind: "service",
        name: "mail",
        state: "failed",
        waiting: false,
        new: 40,
        failures: 40,
        more: true,
        events: Array.from({ length: 40 }, (_, i) =>
          mkEv(2000 - i, {
            kind: "service.failed",
            source_ref: "service:mail",
            title: "Failed",
            body: i === 4 ? "The mail server did not answer" : "The mail server refused the login",
            created_at: atMinutes(5 + i * 4),
          }),
        ),
      },
      ...defaultInbox(),
    ]),
};

/** What was uploaded, and whether it says where it was taken: the camera's note with its list of the place, or Adobe's with a latitude. */
const arrived = [];
const PLACE = /\x88\x25\0\x04\0\0\0\x01|\x25\x88\x04\0\x01\0\0\0|GPSLatitude/;

for (const r of fake.routines) r.next_at += (started - NOW) / 1000;

const http = createServer(async (req, res) => {
  if (req.url === "/heard") {
    const heard = [...outside.heard];
    // One of its own shows that it hears.
    await (await fetch(`http://${at}:${OUT}/seen`)).text();
    return void res.end(JSON.stringify({ heard, hears: outside.heard.includes("GET /seen") }));
  }
  if (req.url === "/arrived") return void res.end(JSON.stringify(arrived));
  if (req.url === "/said") return void res.end(JSON.stringify(said));
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const body = req.url === "/api/blobs" ? bytes : bytes.toString();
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
  if (oldApp && req.url === "/api/version") {
    res.writeHead(426, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ code: "upgrade_required", error: "This server requires a newer Axe. Update the app.", min_protocol: 99 }));
  }
  const r = await fake.answer(fake.origin + req.url, { method: req.method, headers: req.headers, body }).catch(() => null);
  if (!r) return void req.socket.destroy();
  if (body === bytes && r.status === 201) arrived.push({ kind: pictureKind(bytes) ?? "file", size: bytes.length, place: PLACE.test(bytes.toString("latin1")) });
  if (r.body) {
    const { value } = await r.body.getReader().read();
    return void res.writeHead(r.status, { "content-type": "application/octet-stream" }).end(value);
  }
  res.writeHead(r.status, { "content-type": "application/json" });
  res.end(today(await r.text()));
});
new WebSocketServer({ server: http, verifyClient: ({ req }) => req.headers.authorization === `Bearer ${fake.key}` }).on("connection", (ws, req) => {
  const peer = { readyState: 1, onmessage: (e) => ws.send(today(e.data)), close: () => ws.terminate() };
  ws.on("close", () => (peer.readyState = 3));
  fake.sockets.push({ url: req.url, headers: req.headers, ws: peer });
  fake.greet(req.url);
});
http.listen(PORT, () => console.log(`made-up server on ${fake.origin}, key ${fake.key}`));
