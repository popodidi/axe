/**
 * Rendered-renderer plumbing for Vitest + jsdom: mount the real App on a
 * MockApi with a fresh query client and HUD store, a user-event driver with
 * no delays, and a settle step for effects and frames.
 */
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach } from "vitest";
import { App } from "../renderer/app";
import { createHud } from "../renderer/hud-store";
import { FakeMic, type MockApi } from "./mock-api";

// jsdom has no canvas: the dot grid draws nothing there.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;

export const SEED = 20261215;
export const COMMAND = "npm -w axe-desktop test";

// Unmount the last App of each test and let its pending query
// notifications (TanStack's setTimeout batches) run while the document
// still exists: one firing after jsdom's teardown is an unhandled
// "window is not defined" that fails the run with every test green.
afterEach(async () => {
  cleanup();
  await act(() => new Promise((r) => setTimeout(r, 0)));
});

export function mountApp(api: MockApi, mic: FakeMic = new FakeMic()) {
  cleanup();
  document.body.innerHTML = "";
  const hud = createHud();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={api} hud={hud} qc={qc} recorder={mic} />);
  return { user, hud, qc, mic, ...view };
}

export async function settle() {
  await act(async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
  });
}

export const eventually = (check: () => void) => waitFor(check, { timeout: 1500, interval: 5 });
