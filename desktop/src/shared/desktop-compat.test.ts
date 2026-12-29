/** Which Axe a server works with (`desktop_compat`, `[min, max)`) and Axe
 * Edge's exact protocol against a stable server. */
import { describe, expect, it } from "vitest";
import { inRange, rangeFit, rangeOf, refusal } from "./desktop-compat";
import { NODE_PROTOCOL } from "@axe-os/client-core";

const R = { min: "0.15.0", max: "0.17.0", recommended: "0.16.2" };
const stable = (protocol: number, compat: unknown = R) => ({ version: "0.16.2", protocol, min_protocol: 0, build: { artifact: "v0.16.2" }, desktop_compat: compat });

describe("desktop_compat", () => {
  it("is half-open: min in, max out; a pre-release of max is in; no range holds all", () => {
    expect(["0.15.0", "0.16.9", "0.17.0-edge.3.abc1234"].map((v) => inRange(v, R))).toEqual([true, true, true]);
    expect(["0.14.9", "0.17.0", "0.18.0"].map((v) => inRange(v, R))).toEqual([false, false, false]);
    expect(inRange("9.0.0", null)).toBe(true);
    expect(["0.14.0", "0.16.0", "0.17.0"].map((v) => rangeFit(v, R))).toEqual(["app_too_old", "in_range", "server_too_old"]);
    expect(rangeFit("0.1.0", null)).toBe("in_range");
  });

  it("reads only a well-formed range", () => {
    expect(rangeOf(R)).toEqual(R);
    expect(rangeOf({ min: "0.15.0", max: 17 })).toBeNull();
    expect(rangeOf(undefined)).toBeNull();
  });
});

describe("refusal", () => {
  it("Axe: in range connects; out of range, both directions, says who updates", () => {
    expect(refusal(stable(3), "h", { kind: "stable", version: "0.16.0" })).toBeNull();
    expect(refusal(stable(3), "h", { kind: "stable", version: "0.14.0" })).toEqual({
      status: "client_too_old",
      title: "Update Axe to connect to h",
      detail: "h requires Axe 0.15.0 or newer (you have 0.14.0).",
    });
    expect(refusal(stable(3), "h", { kind: "stable", version: "0.17.1" })).toEqual({
      status: "server_too_old",
      title: "Update server h to connect",
      detail: "Axe 0.17.1 is newer than h supports (up to 0.17.0). Update the server or switch profiles.",
    });
    // No range (an edge server, an older one) or no version (development): unbounded.
    expect(refusal(stable(3, null), "h", { kind: "stable", version: "0.30.0" })).toBeNull();
    expect(refusal(stable(3), "h", { kind: "stable", version: null })).toBeNull();
  });

  it("the protocol overlap comes first, for both apps", () => {
    expect(refusal({ version: "0.20.0", protocol: 9, min_protocol: 9 }, "h", { kind: "edge", version: "x" })?.status).toBe("client_too_old");
    expect(refusal({ version: "0.9.0", protocol: 1, min_protocol: 0 }, "h", null)?.status).toBe("server_too_old");
  });

  it("Axe Edge: a stable server only on its exact protocol; an edge server always; ranges ignored", () => {
    const edge = { kind: "edge" as const, version: "0.18.0-edge.9.abc1234" };
    expect(refusal(stable(NODE_PROTOCOL), "h", edge)).toBeNull();
    expect(refusal(stable(NODE_PROTOCOL - 1), "h", edge)).toEqual({
      status: "use_stable",
      title: "Use Axe (stable) for h",
      detail: `h runs stable 0.16.2 (protocol ${NODE_PROTOCOL - 1}); Axe Edge speaks protocol ${NODE_PROTOCOL}. Open this server in Axe, or upgrade h to edge.`,
    });
    expect(refusal({ ...stable(2), build: { artifact: "sha-abc1234" } }, "h", edge)).toBeNull();
    // A server that names no build is not taken for a stable one.
    expect(refusal({ version: "0.16.2", protocol: 2, min_protocol: 0 }, "h", edge)).toBeNull();
  });
});
