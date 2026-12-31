/** What bots made for the made-up server: the widgets of the pictures, and two copies of the one that tries to break out. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { manifestOf } from "../../../packages/client-core/breakout/listener.mjs";
import { NOW } from "../../src/test/fake-server.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const bars = read("./bars.js");
const breakout = read("../../../packages/client-core/breakout/widget.js");

const chart = (id, title, defaults) => ({
  schemaVersion: "canvas.widget.v1",
  id,
  version: "1.0.0",
  source: "store",
  title,
  sizing: { minWidth: 320, minHeight: 220 },
  requestedCapabilities: [{ view: "tasks.list", access: "read" }],
  bindingsSchema: { type: "object", additionalProperties: false, properties: {} },
  configSchema: { type: "object", properties: {} },
  defaults,
});

/** Bookings by hour and day, as a picture on the ground of each look: small squares, the fuller the brighter. */
function heat([low, high]) {
  const [width, height, step, gap] = [1080, 450, 90, 14];
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [day, hour] = [Math.floor(y / step), Math.floor(x / step)];
      const inside = x % step < step - gap && y % step < step - gap;
      const full = Math.min(1, (Math.exp(-((hour - 2.6) ** 2) / 2.4) + 0.8 * Math.exp(-((hour - 8.4) ** 2) / 2)) * (1 - 0.09 * Math.abs(day - 1)));
      for (let c = 0; c < 3; c++) pixels[y * (width * 3 + 1) + 1 + x * 3 + c] = inside ? low[c] + (high[c] - low[c]) * (0.08 + 0.92 * full) : low[c];
    }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

/** The tiles of the pictures: what each widget's `glance` says, and the pins that show them (tiles.yaml). */
const GLANCES = {
  sales: {
    blocks: [
      { type: "stats", items: [{ label: "+12% this week", value: "$4,820", trend: [310, 420, 360, 500, 400, 470, 610, 515, 640, 585, 735, 705] }, { label: "schools paid", value: 31 }, { label: "average", value: "$156" }] },
    ],
  },
  "calendar-load": { blocks: [{ type: "stats", items: [{ label: "so far today", value: 214 }] }] },
  checkout: { title: "Checkout", old: 2 * 3_600_000, stale_after: "1h", blocks: [{ type: "stats", items: [{ label: "median", value: "0.4 s" }] }] },
  storage: { title: "Storage", blocks: [{ type: "bars", items: [{ label: "backups", percent: 72 }] }] },
  "next-release": { title: "Next release", blocks: [{ type: "map", of: "a later version" }, { type: "text", text: "Friday\n2 fixes left" }] },
  services: {
    title: "Services",
    blocks: [{ type: "list", rows: [{ title: "payments", state: "failed 6m ago", tone: "failed" }, { title: "web", state: "up 12 days", tone: "ok" }, { title: "mail", state: "up 3 days", tone: "ok" }] }],
  },
  "busy-hours": { title: "Busy hours", blocks: [] },
};
export const TILES = [
  ["axe.pulse", "wide"],
  ["checkout", "small"],
  ["storage", "small"],
  ["next-release", "small"],
  ["services", "wide"],
  ["busy-hours", "large"],
  ["sales", "wide"],
  ["calendar-load", "small"],
].map(([id, size]) => ({ item: `widget:${id}`, size }));

const store = (fake, bytes) => {
  const sha = createHash("sha256").update(bytes).digest("hex");
  fake.blobs[sha] = bytes;
  return sha;
};

function add(fake, manifest, code, author) {
  const path = `widgets/${manifest.id}/manifest.json`;
  const glance = GLANCES[manifest.id] && `widgets/${manifest.id}/glance.json`;
  fake.docs[path] = { content: JSON.stringify({ ...manifest, entry: { kind: "blob", ref: `blob:${store(fake, code)}` }, glance }), author };
  fake.refs[`widget:${manifest.id}`] = { title: manifest.title, version: manifest.version, path };
}

/** Puts what the tiles show on `fake`, and the widgets that are there only for it. */
export function addTiles(fake) {
  const picture = (colors) => {
    return { image: `blob:${store(fake, heat(colors))}`, alt: "Bookings by hour and day: most from 10 to 12" };
  };
  GLANCES["busy-hours"].blocks = [{ type: "picture", light: picture([[244, 244, 244], [45, 108, 223]]), dark: picture([[36, 36, 36], [130, 172, 240]]) }];
  for (const [id, { title, old = 0, stale_after, blocks }] of Object.entries(GLANCES)) {
    if (title) add(fake, chart(id, title, { stats: [], bars: [["Mon", 40], ["Tue", 80]], top: 100 }), bars, "bot:harbor");
    fake.docs[`widgets/${id}/glance.json`] = { content: JSON.stringify({ updated_at: new Date(NOW - old).toISOString(), stale_after, blocks }), author: "bot:harbor" };
  }
}

/** Puts them on `fake`; `beacon` and `udp`: where the break-out widget tries to get to. */
export function addWidgets(fake, { beacon, udp }) {
  add(
    fake,
    chart("sales", "Sales", {
      stats: [["$4,820", "this week"], ["+12%", "against last week"], ["31", "schools paid"]],
      bars: [["Tue", 640], ["Wed", 910], ["Thu", 720], ["Fri", 1180], ["Sat", 860], ["Sun", 210], ["Today", 300]],
      top: 1500,
      unit: "$",
      heading: "Largest payments",
      rows: [["Northfield School", "$640"], ["Lakeside Academy", "$480"], ["Oak Lane Primary", "$320"], ["St. Mary’s", "$290"]],
    }),
    bars,
    "bot:ledger",
  );
  add(
    fake,
    chart("calendar-load", "Calendar load", {
      note: "Bookings opened per hour, today",
      stats: [["214", "so far"], ["0.4 s", "to open the calendar"]],
      bars: [["5:00", 12], ["6:00", 31], ["7:00", 58], ["8:00", 76], ["9:00", 37]],
      top: 100,
    }),
    bars,
    "bot:scout",
  );
  add(fake, { ...chart("wide-table", "Wide table", { later: 1500, stats: [["3", "rooms"]], bars: [["A", 40], ["B", 80], ["C", 20]], top: 100 }), sizing: { minWidth: 700, minHeight: 220 } }, bars, "bot:scout");
  for (const [name, other] of [["breakout-a", "breakout-b"], ["breakout-b", "breakout-a"]]) add(fake, manifestOf({ name, other, title: name, beacon, udp }), breakout, "bot:scout");
}
