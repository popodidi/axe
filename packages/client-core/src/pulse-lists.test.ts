import { describe, expect, it } from "vitest";
import type { RuntimeReport } from "@axe-os/api-types";
import { pulseRuntimes, pulseSchedules } from "./pulse-lists";
import { pulsePageReads, type PulseData } from "./widget-pulse";
import { SAMPLE_NOW, sampleNodes, sampleRuntimes, textsOf } from "./widget-sample";

const ready = { status: "ready", error: null } as const;
const nodes = { kind: "nodes.list", ...ready, nodes: sampleNodes } as const;

describe("the full page of Pulse", () => {
  it("reads runtimes on the connected node and schedules on the server", () => {
    const reads = pulsePageReads({ nodes });
    expect(reads["runtimes:office-mini"]).toEqual({ kind: "runtimes.list", node: "office-mini" });
    expect(reads["runtimes:old-laptop"]).toBeUndefined();
    expect(reads.services).toEqual({ kind: "services.list" });
    expect(reads.routines).toEqual({ kind: "routines.list" });
  });

  it("keeps a model hold separate from the account, only until its reset", () => {
    const runtime: RuntimeReport = {
      ...sampleRuntimes[0]!,
      quota: { window: "seven_day", utilization: 0.35, resets_at: null, group: null, status: "allowed" },
      model_limits: [
        { model: "Opus", held: true, resets_at: SAMPLE_NOW / 1000 + 60, utilization: 1 },
        { model: "Sonnet", held: false, resets_at: null, utilization: null },
      ],
    };
    const d: PulseData = { nodes, "runtimes:office-mini": { kind: "runtimes.list", ...ready, view: { runtimes: [runtime], harnesses: [], not_installed: [], clis: {}, failed_logins: {} } } };
    expect(pulseRuntimes(d, SAMPLE_NOW)).toMatchObject({
      blocks: [{ items: [{ state: "Ready", blocks: [{ items: [
        { percent: 35, high: false },
        { label: "Opus", percent: 100, high: true, detail: expect.stringMatching(/^out until /) },
        { label: "Sonnet", percent: null },
      ] }] }] }],
    });
    expect(JSON.stringify(pulseRuntimes(d, SAMPLE_NOW + 60000))).not.toContain("out until");
  });

  it("tells an empty list from a failed read", () => {
    const d: PulseData = {
      services: { kind: "services.list", ...ready, services: [] },
      routines: { kind: "routines.list", status: "error", error: "offline", routines: [] },
    };
    expect(textsOf(pulseSchedules(d, "", SAMPLE_NOW))).toEqual(expect.arrayContaining(["No services to show.", "Couldn’t load routines."]));
  });
});
