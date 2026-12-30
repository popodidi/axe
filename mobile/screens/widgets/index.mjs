/** What bots made for the made-up server: the widgets of the pictures, and two copies of the one that tries to break out. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { manifestOf } from "../../../packages/client-core/breakout/listener.mjs";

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

/** Puts them on `fake`; `beacon` and `udp`: where the break-out widget tries to get to. */
export function addWidgets(fake, { beacon, udp }) {
  const add = (manifest, code, author) => {
    const sha = createHash("sha256").update(code).digest("hex");
    fake.blobs[sha] = code;
    const path = `widgets/${manifest.id}/manifest.json`;
    fake.docs[path] = { content: JSON.stringify({ ...manifest, entry: { kind: "blob", ref: `blob:${sha}` } }), author };
    fake.refs[`widget:${manifest.id}`] = { title: manifest.title, version: manifest.version, path };
  };
  add(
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
    chart("calendar-load", "Calendar load", {
      note: "Bookings opened per hour, today",
      stats: [["214", "so far"], ["0.4 s", "to open the calendar"]],
      bars: [["5:00", 12], ["6:00", 31], ["7:00", 58], ["8:00", 76], ["9:00", 37]],
      top: 100,
    }),
    bars,
    "bot:scout",
  );
  add({ ...chart("wide-table", "Wide table", { stats: [["3", "rooms"]], bars: [["A", 40], ["B", 80], ["C", 20]], top: 100 }), sizing: { minWidth: 700, minHeight: 220 } }, bars, "bot:scout");
  for (const [name, other] of [["breakout-a", "breakout-b"], ["breakout-b", "breakout-a"]]) add(manifestOf({ name, other, title: name, beacon, udp }), breakout, "bot:scout");
}
