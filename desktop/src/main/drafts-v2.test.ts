import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeDraftWire, encodeDraftWire } from "../shared/draft";
import { DraftStore, draftKey } from "./drafts";

describe("DraftStore v2 (canonical-only mentions)", () => {
  it("reads v1 strings transparently and persists canonical-only mentions without protected titles", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-drafts-v2-"));
    try {
      const file = join(dir, "drafts.json");
      const k = draftKey("p1", "owner", 7);
      // Legacy v1 file
      writeFileSync(file, JSON.stringify({ version: 1, drafts: { [k]: "legacy plain draft" } }));
      const s1 = new DraftStore(file);
      expect(s1.get(k)).toBe("legacy plain draft");

      // Write canonical mention draft
      const wire = encodeDraftWire({
        text: "See task:412",
        mentions: [{ offset: 4, length: 8, kind: "task", id: "412" }],
      });
      s1.set(k, wire);
      s1.flush();

      const rawDisk = readFileSync(file, "utf8");
      const parsedDisk = JSON.parse(rawDisk) as { version: number; drafts: Record<string, unknown> };
      expect(parsedDisk.version).toBe(2);
      expect(rawDisk).not.toContain("title");
      expect(rawDisk).not.toContain("Automated deployment");

      const s2 = new DraftStore(file);
      expect(decodeDraftWire(s2.get(k))).toEqual({
        text: "See task:412",
        mentions: [{ offset: 4, length: 8, kind: "task", id: "412" }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
