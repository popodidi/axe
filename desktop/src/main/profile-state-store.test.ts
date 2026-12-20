import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_UI_STATE_BYTES, ProfileStateStore, STATE_DEBOUNCE_MS } from "./profile-state-store";

function manualTimers() {
  let pending: { fn: () => void; ms: number } | null = null;
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number) => (pending = { fn, ms }),
      clearTimeout: () => (pending = null),
    },
    pending: () => pending,
    fire: () => {
      const p = pending;
      pending = null;
      p?.fn();
    },
  };
}

const dirs: string[] = [];
const tmpFile = () => {
  const d = mkdtempSync(join(tmpdir(), "axe-ui-state-"));
  dirs.push(d);
  return join(d, "ui-state.json");
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ProfileStateStore", () => {
  it("keeps one entry per profile across a relaunch (debounced, atomic, 0600)", () => {
    const file = tmpFile();
    const t = manualTimers();
    const a = new ProfileStateStore(file, MAX_UI_STATE_BYTES, t.timers);
    a.set("p1", { version: 1, companion: { form: "full" } });
    a.set("p2", { version: 1, companion: { form: "hidden" } });
    expect(t.pending()?.ms).toBe(STATE_DEBOUNCE_MS);
    expect(() => statSync(file)).toThrow();
    t.fire();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const b = new ProfileStateStore(file);
    expect(b.get("p1")).toEqual({ version: 1, companion: { form: "full" } });
    expect(b.get("p2")).toEqual({ version: 1, companion: { form: "hidden" } });
    expect(b.get("p3")).toBeNull();
  });

  it("flush writes a pending change at once (quit)", () => {
    const file = tmpFile();
    const t = manualTimers();
    const a = new ProfileStateStore(file, MAX_UI_STATE_BYTES, t.timers);
    a.set("p1", { a: 1 });
    a.flush();
    expect(t.pending()).toBeNull();
    expect(new ProfileStateStore(file).get("p1")).toEqual({ a: 1 });
    a.set("p1", null);
    a.flush();
    expect(new ProfileStateStore(file).get("p1")).toBeNull();
  });

  it("starts empty on a corrupt, other-version or missing file", () => {
    const file = tmpFile();
    expect(new ProfileStateStore(file).get("p1")).toBeNull();
    writeFileSync(file, "{not json");
    expect(new ProfileStateStore(file).get("p1")).toBeNull();
    writeFileSync(file, JSON.stringify({ version: 99, workspaces: { p1: { a: 1 } } }));
    expect(new ProfileStateStore(file).get("p1")).toBeNull();
    writeFileSync(file, JSON.stringify({ version: 1, workspaces: { p1: "x", p2: { a: 2 } } }));
    const s = new ProfileStateStore(file);
    expect(s.get("p1")).toBeNull();
    expect(s.get("p2")).toEqual({ a: 2 });
  });

  it("drops an entry over its size cap and keeps the last good one", () => {
    const file = tmpFile();
    const t = manualTimers();
    const s = new ProfileStateStore(file, 64, t.timers);
    s.set("p1", { a: 1 });
    s.set("p1", { a: "x".repeat(100) });
    t.fire();
    expect(JSON.parse(readFileSync(file, "utf8")).workspaces.p1).toEqual({ a: 1 });
  });
});
