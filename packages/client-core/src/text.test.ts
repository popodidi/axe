import { describe, expect, it } from "vitest";
import { formatTaskStateLabel } from "./text";

describe("formatTaskStateLabel", () => {
  it("keeps distinct states distinct and handles unknown snake_case values cleanly", () => {
    const known = ["pending", "in_progress", "blocked", "waiting", "escalated", "done"].map(
      formatTaskStateLabel,
    );
    expect(new Set(known).size).toBe(6);
    expect(formatTaskStateLabel("queued_retry")).toBe("Queued retry");
    expect(formatTaskStateLabel("  in_progress  ")).toBe("In progress");
    expect(formatTaskStateLabel("")).toBe("");
    expect(formatTaskStateLabel("   ")).toBe("");
  });
});
