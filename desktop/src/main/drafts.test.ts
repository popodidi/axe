/** The draft store on a real file system: debounced atomic writes, 0600,
 * a flush on quit, survival across a restart, and a corrupt file. */
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DRAFT_DEBOUNCE_MS as DEBOUNCE_MS, draftKey } from "@axe-os/client-core";
import { DraftStore } from "./drafts";

function clock() {
  let q: { fn: () => void; at: number }[] = [];
  let now = 0;
  return {
    setTimeout: (fn: () => void, ms: number) => {
      const t = { fn, at: now + ms };
      q.push(t);
      return t;
    },
    clearTimeout: (h: unknown) => void (q = q.filter((t) => t !== h)),
    advance(ms: number) {
      now += ms;
      const due = q.filter((t) => t.at <= now);
      q = q.filter((t) => t.at > now);
      due.forEach((t) => t.fn());
    },
  };
}

describe("DraftStore", () => {
  const dir = () => join(mkdtempSync(join(tmpdir(), "axe-drafts-")), "state", "drafts.json");

  it("debounces writes, then survives a restart", () => {
    const file = dir();
    const c = clock();
    const s = new DraftStore(file, c);
    const k = draftKey("default", "owner", 3);
    s.set(k, "h");
    s.set(k, "he");
    s.set(k, "hello");
    expect(() => readFileSync(file)).toThrow();
    c.advance(DEBOUNCE_MS - 1);
    expect(() => readFileSync(file)).toThrow();
    c.advance(1);
    expect(new DraftStore(file).get(k)).toBe("hello");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("flushes a pending write on quit and deletes cleared drafts", () => {
    const file = dir();
    const c = clock();
    const s = new DraftStore(file, c);
    const a = draftKey("p", "owner", 1);
    const b = draftKey("p", "bot:cos", 1);
    s.set(a, "one");
    s.set(b, "other principal");
    s.flush();
    let again = new DraftStore(file);
    expect([again.get(a), again.get(b)]).toEqual(["one", "other principal"]);
    s.set(a, "");
    s.flush();
    again = new DraftStore(file);
    expect([again.get(a), again.get(b)]).toEqual(["", "other principal"]);
    expect(JSON.parse(readFileSync(file, "utf8")).drafts).toEqual({ [b]: "other principal" });
  });

  it("starts empty on a corrupt or foreign file", () => {
    const file = dir();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{not json");
    expect(new DraftStore(file).get("x")).toBe("");
    writeFileSync(file, JSON.stringify({ version: 9, drafts: { x: "y" } }));
    expect(new DraftStore(file).get("x")).toBe("");
  });
});
