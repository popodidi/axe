// @vitest-environment jsdom
/**
 * Native fullscreen state and traffic-light inset transitions in the renderer:
 * windowed -> native fullscreen -> restored windowed, initial-fullscreen mount,
 * non-macOS default (no inset), and interactive chrome controls throughout.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "./app";
import { createHud } from "./hud-store";
import { MockApi, fakeRecorder } from "../test/mock-api";

afterEach(cleanup);

describe("native fullscreen window state", () => {
  it("clears the traffic-light inset on native fullscreen enter and restores it on exit", async () => {
    const user = userEvent.setup();
    const api = new MockApi();
    const hud = createHud();
    hud.getState().setForm("full");
    render(<App api={api} hud={hud} recorder={fakeRecorder} />);

    await screen.findByTestId("chat-list-toggle");
    expect(screen.getByTestId("title-bar").getAttribute("data-traffic-lights-inset")).toBe("true");
    expect(screen.getByTestId("title-bar").getAttribute("data-fullscreen")).toBeNull();

    // Enter native macOS fullscreen: inset collapses, controls stay interactive.
    act(() => api.setWindowState({ fullscreen: true }));
    await waitFor(() => {
      const bar = screen.getByTestId("title-bar");
      expect(bar.getAttribute("data-fullscreen")).toBe("true");
      expect(bar.getAttribute("data-traffic-lights-inset")).toBe("false");
    });

    const toggle = screen.getByTestId("chat-list-toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    // Exit native macOS fullscreen: traffic-light inset is restored.
    act(() => api.setWindowState({ fullscreen: false }));
    await waitFor(() => {
      const bar = screen.getByTestId("title-bar");
      expect(bar.getAttribute("data-fullscreen")).toBeNull();
      expect(bar.getAttribute("data-traffic-lights-inset")).toBe("true");
    });
  });

  it("hydrates immediately when mounted while the window is already in native fullscreen", async () => {
    const api = new MockApi();
    api.windowState = { fullscreen: true, trafficLightsInset: false };
    render(<App api={api} recorder={fakeRecorder} />);

    await screen.findByTestId("chrome-search");
    await waitFor(() => {
      const bar = screen.getByTestId("title-bar");
      expect(bar.getAttribute("data-fullscreen")).toBe("true");
      expect(bar.getAttribute("data-traffic-lights-inset")).toBe("false");
    });
  });

  it("omits traffic-light inset on non-macOS windowed mode", async () => {
    const api = new MockApi();
    api.windowState = { fullscreen: false, trafficLightsInset: false };
    render(<App api={api} recorder={fakeRecorder} />);

    await screen.findByTestId("chrome-search");
    await waitFor(() => {
      const bar = screen.getByTestId("title-bar");
      expect(bar.getAttribute("data-fullscreen")).toBeNull();
      expect(bar.getAttribute("data-traffic-lights-inset")).toBe("false");
    });
  });
});
