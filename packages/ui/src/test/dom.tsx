/**
 * Rendered-component MBT plumbing for Vitest + jsdom (the *.mbt.test.tsx
 * suites): a fresh render per generated sequence, a user-event driver with
 * no artificial delays, a settle step for Base UI's open/close transitions,
 * and the end-of-run coverage gate. Test-only: not exported by the package.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { expect } from "vitest";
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
