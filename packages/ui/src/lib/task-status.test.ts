import { describe, expect, it } from "vitest";
import { formatTaskStateLabel } from "./task-status";

describe("formatTaskStateLabel", () => {
  it("formats known task states into human-readable labels", () => {
    expect(formatTaskStateLabel("pending")).toBe("Pending");
    expect(formatTaskStateLabel("in_progress")).toBe("In progress");
    expect(formatTaskStateLabel("blocked")).toBe("Blocked");
    expect(formatTaskStateLabel("waiting")).toBe("Waiting");
    expect(formatTaskStateLabel("escalated")).toBe("Escalated");
    expect(formatTaskStateLabel("done")).toBe("Done");
  });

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
