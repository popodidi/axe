import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeDraftWire, draftKey, encodeDraftWire } from "@axe-os/client-core";
import { DraftStore } from "./drafts";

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

  it("persists uploaded attachment refs (including attachment-only drafts) and sanitizes untrusted disk entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-drafts-v2-att-"));
    try {
      const file = join(dir, "drafts.json");
      const k1 = draftKey("p1", "owner", 7);
      const k2 = draftKey("p1", "owner", 8);
      const shaA = "a".repeat(64);
      const shaB = "b".repeat(64);

      const s1 = new DraftStore(file);
      // Attachment-only draft (empty text)
      s1.set(
        k1,
        encodeDraftWire({
          text: "",
          mentions: [],
          attachments: [{ sha256: shaA, name: "diagram.png", mime: "image/png", size: 2048 }],
        }),
      );
      // Text + mention + attachment draft
      s1.set(
        k2,
        encodeDraftWire({
          text: "Check task:99",
          mentions: [{ offset: 6, length: 7, kind: "task", id: "99" }],
          attachments: [{ sha256: shaB, name: "report.txt", mime: "text/plain; charset=utf-8", size: 512 }],
        }),
      );
      s1.flush();

      const s2 = new DraftStore(file);
      expect(decodeDraftWire(s2.get(k1))).toEqual({
        text: "",
        mentions: [],
        attachments: [{ sha256: shaA, name: "diagram.png", mime: "image/png", size: 2048 }],
      });
      expect(decodeDraftWire(s2.get(k2))).toEqual({
        text: "Check task:99",
        mentions: [{ offset: 6, length: 7, kind: "task", id: "99" }],
        attachments: [{ sha256: shaB, name: "report.txt", mime: "text/plain; charset=utf-8", size: 512 }],
      });

      // Clearing deletes the draft cleanly
      s2.set(k1, "");
      s2.flush();
      expect(new DraftStore(file).get(k1)).toBe("");

      // Untrusted disk payload with invalid sha256, control chars, and extra fields is sanitized
      writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          drafts: {
            [k1]: {
              text: "",
              mentions: [],
              attachments: [
                { sha256: "not-a-sha", name: "bad.png" },
                { sha256: shaA, name: "bad\nname.png" },
                { sha256: shaA.toUpperCase(), name: "valid.png", mime: "image/png", size: 42, secret: "leaked" },
              ],
            },
          },
        }),
      );
      const s3 = new DraftStore(file);
      expect(decodeDraftWire(s3.get(k1))).toEqual({
        text: "",
        mentions: [],
        attachments: [{ sha256: shaA, name: "valid.png", mime: "image/png", size: 42 }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
