import { describe, expect, it } from "vitest";
import { compat, maxBlobBytes, NODE_PROTOCOL } from "./protocol";

describe("protocol", () => {
  it("negotiates by protocol overlap, not by version", () => {
    expect(compat({ protocol: 2, min_protocol: 0 })).toEqual({ ok: true });
    expect(compat({ protocol: 5, min_protocol: 2 })).toEqual({ ok: true });
    expect(compat({ protocol: 5, min_protocol: 3 })).toEqual({ ok: false, reason: "client_too_old", need: 3 });
    expect(compat({ protocol: 1, min_protocol: 0 })).toEqual({ ok: false, reason: "server_too_old", have: 1 });
    expect(maxBlobBytes({ capabilities: ["chat_threads", "max_blob_bytes:1048576"] })).toBe(1048576);
    expect(maxBlobBytes({ max_blob_bytes: 7 })).toBe(7);
    expect(maxBlobBytes({})).toBeNull();
  });

  it("pins the bundled node's protocol to axe's own", async () => {
    const { readFileSync } = await import("node:fs");
    const rust = readFileSync(new URL("../../../crates/axe-core/src/version.rs", import.meta.url), "utf8");
    expect(Number(/pub const PROTOCOL: u32 = (\d+);/.exec(rust)?.[1])).toBe(NODE_PROTOCOL);
  });
});
