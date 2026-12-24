/**
 * Sends what the user allowed of Axe Desktop's log. Loaded only when there is
 * a destination, and no build has one yet. `telemetry/` at the top of the
 * repository lists all that can be sent.
 *
 * Basic goes to the destination itself, Usage to the axe server the app is
 * connected to, which passes it on.
 */
import type { Level } from "../../../shared/privacy";
import { readChoices } from "../choices";
import type { SendPlace } from "../config";
import type { TelemetryStore } from "../store";
import type { Sender as From } from "./batch";
import { direct, judge, type Answer } from "./carrier";
import { Sender, type Allowed } from "./sender";

export { turnedOff } from "./sender";

/** `POST /api/telemetry` of the connected server; null: there is none, a thrown error: no answer. */
export type Relay = (batch: Uint8Array) => Promise<{ status: number; retryAfter: string | null; body: Uint8Array } | null>;

/** The user's answers, and the most the server's admin allows. Without a file that can be read there are none, and nothing is sent. */
export async function allowed(place: SendPlace, serverMax: Level = "usage"): Promise<Allowed> {
  const c = await readChoices(place.dir);
  if (typeof c.notice_at !== "number" || c.basic === false || serverMax === "off") return { basicSince: null, usageSince: null };
  // Off and on again starts anew.
  const basicSince = Math.max(c.notice_at, typeof c.basic_at === "number" ? c.basic_at : 0);
  const usage = place.send === "usage" && serverMax === "usage" && c.usage === true && typeof c.usage_at === "number";
  return { basicSince, usageSince: usage ? c.usage_at! : null, autoReports: c.auto_reports === true };
}

export function start(o: { place: SendPlace; destination: string; store: TelemetryStore; from: From; settle: () => Promise<void>; relay?: Relay; serverMax?: () => Promise<Level | null> }) {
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
      const max = o.serverMax ? await o.serverMax() : "usage";
      // Not known yet is no "no": what waits stays, and nothing goes out.
      wait = max === null ? 10 : await sender.step(seconds(), await allowed(o.place, max));
    } catch {
      // Whatever it was, the app does not see it.
    }
    setTimeout(() => void look(), wait * 1000).unref();
  };
  void look();
}
