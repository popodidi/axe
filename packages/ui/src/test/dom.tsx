/**
 * Rendered-component plumbing for Vitest + jsdom: a fresh render per test or
 * generated sequence, a user-event driver with no artificial delays, a fake
 * clock for delays, a settle step for Base UI's open/close transitions, and
 * the model suites' (*.mbt.test.tsx) end-of-run coverage gate. Test-only: not
 * exported by the package.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { mbtSeeds, type Coverage, type MbtConfig } from "../testing";

// jsdom has no layout: a no-op ResizeObserver (Tabs re-places its
// indicator on resize).
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

/**
 * The suites' pinned default seed: a plain `npm test` (pull requests) is a
 * bounded deterministic run; AXE_MBT_SEED explores, and then runs this seed
 * too (`mbtSeeds`), so every run must cover each model fully.
 */
export const SEED = 20261214;

/** The replay command printed with every seed. */
export const COMMAND = "npm -w @axe-os/ui test";

/** A per-model test timeout that scales with AXE_MBT_CASES and the seeds run (`mbtSeeds`). */
export const timeoutFor = (config: MbtConfig, perCaseMs = 400) =>
  Math.max(60_000, config.cases * perCaseMs) * mbtSeeds(config).length;

/** Render one sequence's tree on a clean document. */
export function mount(ui: ReactElement) {
  cleanup();
  document.body.innerHTML = "";
  const user = userEvent.setup({ delay: null });
  const view = render(ui);
  return { user, ...view };
}

/**
 * Fake timers for every test of the file or `describe` it is called in: time
 * passes only through `pass`. Testing Library and user-event wait on timers
 * themselves and look for `jest` to move a fake clock on, so it gets one.
 */
export function useFakeClock() {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("jest", { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
}

/** Let `ms` of the fake clock pass in short steps, so React commits and Base
 * UI's transition frames run between timers. */
export async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 10) await act(async () => void (await vi.advanceTimersByTimeAsync(Math.min(10, left))));
}

/** Let effects, microtasks and an animation frame run (Base UI unmounts a
 * closed popup after its transition, which jsdom finishes at once). */
export async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  });
}

/** Wait (briefly) until the real UI reaches the model's expectation. */
export const eventually = (check: () => void) => waitFor(check, { timeout: 1000, interval: 5 });

export const active = () => document.activeElement as HTMLElement | null;

/** Print and write the coverage report, then require full coverage. */
export function finish(cov: Coverage, config: MbtConfig) {
  cov.write(config, COMMAND);
  console.log(cov.markdown(config, COMMAND));
  expect(cov.missing()).toEqual({ states: [], transitions: [], guards: [], invariants: [], faults: [] });
}

/** A promise the test settles by hand (a write in flight). */
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
