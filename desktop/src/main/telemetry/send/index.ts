/**
 * Sends what the user allowed of Axe Desktop's log. Loaded only when there is
 * a destination, and no build has one yet. `telemetry/` at the top of the
 * repository lists all that can be sent.
 *
 * Basic goes to the destination itself, Usage to the axe server the app is
 * connected to, which passes it on.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SendPlace } from "../config";
import type { TelemetryStore } from "../store";
import type { Sender as From } from "./batch";
import { direct, judge, type Answer } from "./carrier";
import { Sender, type Allowed } from "./sender";

export { turnedOff } from "./sender";

/** `POST /api/telemetry` of the connected server; null: there is none, a thrown error: no answer. */
export type Relay = (batch: Uint8Array) => Promise<{ status: number; retryAfter: string | null; body: Uint8Array } | null>;

/** The user's answers (`<dir>/choices.json`). Without a file that can be read there are none, and nothing is sent. */
export async function allowed(place: SendPlace): Promise<Allowed> {
  const none = { basicSince: null, usageSince: null };
  try {
    const c = JSON.parse(await readFile(join(place.dir, "choices.json"), "utf8")) as { notice_at?: unknown; usage?: unknown; usage_at?: unknown } | null;
    if (typeof c?.notice_at !== "number") return none;
    return { basicSince: c.notice_at, usageSince: place.send === "usage" && c.usage === true && typeof c.usage_at === "number" ? c.usage_at : null };
  } catch {
    return none;
  }
}

export function start(o: { place: SendPlace; destination: string; store: TelemetryStore; from: From; settle: () => Promise<void>; relay?: Relay }) {
  const relay = async (batch: Uint8Array): Promise<Answer> => {
    try {
      const r = await o.relay?.(batch);
      return r ? judge(r.status, r.retryAfter, r.body) : { is: "not_yet" };
    } catch {
      return { is: "later", why: "the axe server could not be reached" };
    }
  };
  const seconds = () => Math.floor(Date.now() / 1000);
  const sender = new Sender(
    {
      dir: o.place.dir,
      from: o.from,
      lines: (from, until, wants) => o.store.lines(from, until, wants),
      settle: o.settle,
      carry: (kind, batch) => (kind === "basic" ? direct(o.destination, batch) : relay(batch)),
      log: (msg) => console.info(`axe-desktop: ${msg}`),
    },
    seconds(),
  );
  const look = async () => {
    let wait = 60;
    try {
      wait = await sender.step(seconds(), await allowed(o.place));
    } catch {
      // Whatever it was, the app does not see it.
    }
    setTimeout(() => void look(), wait * 1000).unref();
  };
  void look();
}
