/**
 * The tour's permission (`RcHost.setTour`): the owner's press lets that bot
 * control the window without a question, for the tour only. It never covers
 * screenshots, and it is gone with the tour, a take-over, Remote control off,
 * another profile and a restart (it is kept in memory only).
 */
import { describe, expect, it } from "vitest";
import type { RcSettings } from "../../shared/profiles";
import { RC_TOUR_MS, type RcRequest, type RcUiCall, type RcUiReply } from "../../shared/rc";
import { RcHost } from "./rc-host";

function rig(policy: Partial<RcSettings> = {}) {
  const p: RcSettings = { enabled: true, allowedBots: [], mutedBots: [], screenshotAllowedBots: [], ...policy };
  const timers: { fn: () => void; ms: number; off: boolean }[] = [];
  let client = "c1";
  const host = new RcHost({
    ui: async (call: RcUiCall): Promise<RcUiReply> =>
      call.op === "window" ? { ok: true, value: { chat: { form: "side" }, canvas: null, over: null } } : { ok: true, value: call.op === "apply" ? call.patch : { "companion.form": "side" } },
    screenshot: async (args) => ({ ok: true, body: { target: args.target } }),
    info: () => ({ client_id: client, name: "test-mac", profile: "Home", app_version: "0.1.0" }),
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const t = { fn, ms, off: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (t: unknown) => void ((t as { off: boolean }).off = true),
    },
    policy: { get: () => ({ ...p }), set: (n) => Object.assign(p, n) },
  });
  let rid = 0;
  const as = (bot: string, run: number, verb: RcRequest["verb"], body: unknown) => host.handle({ rid: ++rid, actor: { principal: `bot:${bot}`, kind: "bot", run }, verb, body });
  return { host, p, timers, as, move: (id: string) => void (client = id), set: (run = 1, bot = "cos") => as(bot, run, "set", { "companion.form": "side" }) };
}
const asks = { ok: false, error: { code: "rc_consent_pending" } };
const over = { ok: false, error: { code: "rc_ended" } };

describe("the tour's permission", () => {
  it("lets that bot control the window in every run, unasked; another bot is asked", async () => {
    const t = rig();
    t.host.setTour("cos");
    expect(t.host.driveView().tour).toBe("cos");
    expect(await t.set(1)).toMatchObject({ ok: true });
    // One driver at a time, as ever.
    t.host.onRunEnded(1);
    expect(await t.set(2)).toMatchObject({ ok: true });
    expect(t.host.driveView().prompt).toBeNull();
    expect(await t.as("cos", 3, "brief", {})).toMatchObject({ ok: true });
    expect(await t.set(9, "ops")).toMatchObject(asks);
    expect(t.p).toMatchObject({ allowedBots: [], mutedBots: [] });
  });

  it("covers a muted bot too: the owner has just asked for it", async () => {
    const t = rig({ mutedBots: ["cos"] });
    t.host.setTour("cos");
    expect(await t.set()).toMatchObject({ ok: true });
    expect(t.p.mutedBots).toEqual(["cos"]);
  });

  it("does not cover a screenshot", async () => {
    const t = rig();
    t.host.setTour("cos");
    expect(await t.host.handle({ rid: 1, actor: { principal: "bot:cos", kind: "bot", run: 1 }, verb: "do", path: "workspace.screenshot", body: { target: "canvas" } })).toMatchObject(asks);
    expect(t.host.driveView().prompt).toMatchObject({ bot: "cos", kind: "screenshot" });
  });

  it("ends with the tour, for the running run and for one that had let go", async () => {
    const t = rig();
    t.host.setTour("cos");
    await t.set(2);
    await t.as("cos", 2, "end", {});
    expect(await t.set(1)).toMatchObject({ ok: true });
    t.host.setTour(null);
    expect(t.host.driveView()).toMatchObject({ tour: null, leases: [] });
    expect(await t.set(1)).toMatchObject(over);
    expect(await t.set(2)).toMatchObject(over);
    expect(await t.set(3)).toMatchObject(asks);
    expect((await t.as("cos", 4, "brief", {})).ok).toBe(false);
  });

  it("goes on when the owner continues with the same bot", async () => {
    const t = rig();
    t.host.setTour("cos");
    await t.set(1);
    t.host.setTour("cos");
    expect(await t.set(1)).toMatchObject({ ok: true });
  });

  it("ends when the owner takes over, turns Remote control off, or an hour is over", async () => {
    for (const end of ["take over", "off", "hour"]) {
      const t = rig();
      t.host.setTour("cos");
      await t.set(1);
      if (end === "take over") t.host.takeOver();
      else if (end === "off") {
        t.p.enabled = false;
        t.host.onPolicyChanged();
        t.p.enabled = true;
        t.host.onPolicyChanged();
      } else t.timers.find((x) => x.ms === RC_TOUR_MS && !x.off)!.fn();
      expect(t.host.driveView(), end).toMatchObject({ tour: null, leases: [] });
      expect(await t.set(1), end).toMatchObject(over);
      expect(await t.set(2), end).toMatchObject(asks);
    }
  });

  it("is not given while Remote control is off, and holds in its own profile only", async () => {
    const off = rig({ enabled: false });
    off.host.setTour("cos");
    expect(off.host.driveView().tour).toBeNull();
    const t = rig();
    t.host.setTour("cos");
    t.move("c2");
    expect(t.host.driveView().tour).toBeNull();
    expect(await t.set()).toMatchObject(asks);
  });

  it("leaves a bot the owner always allows as it was", async () => {
    const t = rig({ allowedBots: ["cos"] });
    t.host.setTour("cos");
    await t.set(1);
    t.host.setTour(null);
    expect(await t.set(1)).toMatchObject({ ok: true });
  });
});
