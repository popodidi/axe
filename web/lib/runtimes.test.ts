import { describe, expect, it } from "vitest";
import { onNode, sealedFor } from "./runtimes";

describe("runtimes", () => {
  it("takes only a sealed reply to the open form", () => {
    expect(sealedFor("  sealed.v1.ab12.QUJD\n", "ab12")).toBe("sealed.v1.ab12.QUJD");
    expect(sealedFor("sealed.v1.ff00.QUJD", "ab12")).toBe(null);
    expect(sealedFor("sk-plain-secret", "ab12")).toBe(null);
    expect(sealedFor("sealed.v1.ab12.QU JD", "ab12")).toBe(null);
  });

  it("adds the node to a runtime path", () => {
    expect(onNode("/api/runtimes", "b")).toBe("/api/runtimes?node=b");
    expect(onNode("/api/runtimes/x?pending=1", "b")).toBe("/api/runtimes/x?pending=1&node=b");
    expect(onNode("/api/runtimes", null)).toBe("/api/runtimes");
  });
});
