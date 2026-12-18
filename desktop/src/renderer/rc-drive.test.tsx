// @vitest-environment jsdom
/**
 * Shell remote-control UI (axe-desktop-shell.md §5): consent modal (above ⌘K),
 * Watching / Driving / Paused / Taken over chrome pills and frame, ⌘. takeover,
 * ⌘K Take over item, attribution Undo, and Settings > Remote Control.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EMPTY_RC_DRIVE } from "../shared/rc";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { openSettings } from "../test/settings";

describe("Desktop remote-control UI", () => {
  it("renders consent dialog above global search with Allow once / Allow this run / Always allow / Don't allow and Escape", async () => {
    const api = new MockApi();
    const { user, hud } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    // Open global search (⌘K), then push a consent prompt from Main.
    act(() => hud.getState().setCmdk(true));
    expect(screen.getByTestId("cmdk-panel")).toBeTruthy();
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        prompt: {
          id: "rcp-1",
          kind: "request",
          run: 7,
          bot: "cos",
          detail: 'companion.form = "side"',
          reason: "dock the chat",
        },
      }),
    );

    const consent = await screen.findByTestId("rc-consent-dialog");
    expect(consent.textContent).toContain('companion.form = "side"');
    expect(consent.textContent).toContain("dock the chat");
    expect(within(consent).getByTestId("rc-consent-once").textContent).toContain("Allow once");
    expect(within(consent).getByTestId("rc-consent-run").textContent).toContain("Allow this run");
    expect(within(consent).getByTestId("rc-consent-always").textContent).toContain("Always allow cos");
    expect(within(consent).getByTestId("rc-consent-deny")).toBeTruthy();

    await user.click(within(consent).getByTestId("rc-consent-run"));
    expect(api.calls.find((c) => c.method === "rcRespondConsent")?.args).toEqual(["rcp-1", "allow_run"]);

    // Escape dismisses and forwards deny.
    api.calls.length = 0;
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        prompt: { id: "rcp-2", kind: "request", run: 8, bot: "cos", detail: "Read window state", reason: "" },
      }),
    );
    await screen.findByTestId("rc-consent-dialog");
    await user.keyboard("{Escape}");
    expect(api.calls.find((c) => c.method === "rcRespondConsent")?.args).toEqual(["rcp-2", "deny"]);
  });

  it("shows Watching, Driving, Paused and Taken over states, ⌘. takeover, ⌘K action, and Undo all", async () => {
    const api = new MockApi();
    const { user, hud } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    // Watching: neutral pill, no active frame.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        watcher: { run: 7, bot: "cos", state: "watching", reason: "", since: "2026-12-17T00:00:00Z", changes: 0 },
      }),
    );
    const watchingPill = screen.getByTestId("rc-drive-pill");
    expect(watchingPill.getAttribute("data-tone")).toBe("watching");
    expect(watchingPill.textContent).toContain("cos · Watching");
    expect(watchingPill.getAttribute("title")).toContain("cos can see this window (read only)");
    expect(watchingPill.getAttribute("aria-label")).toContain("cos can see this window (read only)");
    expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe("idle");

    // Driving: active frame, compact driving pill with detail in tooltip/aria-label, attribution bar with Undo.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        driver: { run: 7, bot: "cos", state: "driving", reason: "", since: "2026-12-17T00:00:00Z", changes: 1 },
        lastChange: {
          id: 11,
          actor: "cos",
          isOwner: false,
          summary: "docked the companion",
          paths: ["companion.form"],
          at: "2026-12-17T00:00:01Z",
          canUndo: true,
          target: "companion",
        },
      }),
    );
    expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe("driving");
    const drivingPill = screen.getByTestId("rc-drive-pill");
    expect(drivingPill.textContent).toContain("cos · Driving");
    expect(drivingPill.getAttribute("title")).toContain("cos is controlling this window · docked the companion");
    expect(drivingPill.getAttribute("aria-label")).toContain("cos is controlling this window · docked the companion");
    expect(screen.getByTestId("rc-attribution").textContent).toContain("cos docked the companion");

    // Clicking Allow once on a prompt while driving must NOT fire rcHumanInput().
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        driver: { run: 7, bot: "cos", state: "driving", reason: "", since: "2026-12-17T00:00:00Z", changes: 1 },
        prompt: { id: "rcp-set", kind: "request", run: 7, bot: "cos", reason: "switch theme", detail: 'settings.theme = "dark"' },
      }),
    );
    const consent = await screen.findByTestId("rc-consent-dialog");
    await user.click(within(consent).getByTestId("rc-consent-once"));
    expect(api.calls.some((c) => c.method === "rcHumanInput")).toBe(false);
    expect(api.calls.find((c) => c.method === "rcRespondConsent")?.args).toEqual(["rcp-set", "allow_once"]);

    // Global search includes "Take over from cos".
    act(() => hud.getState().setCmdk(true));
    expect(screen.getByTestId("cmdk-panel").textContent).toContain("Take over from cos");
    act(() => hud.getState().setCmdk(false));

    // Paused: dim frame, Resume button.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        driver: { run: 7, bot: "cos", state: "paused", reason: "", since: "2026-12-17T00:00:00Z", changes: 1 },
      }),
    );
    expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe("paused");
    await user.click(screen.getByTestId("rc-resume"));
    expect(api.calls.some((c) => c.method === "rcResume")).toBe(true);

    // ⌘. triggers takeover.
    await user.keyboard("{Control>}.{/Control}");
    expect(api.calls.some((c) => c.method === "rcTakeOver")).toBe(true);

    // Taken over: Undo all button.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        takenOver: { bot: "cos", run: 7, changes: 2, canUndoAll: true, until: Date.now() + 10_000 },
      }),
    );
    expect(screen.getByTestId("rc-drive-pill").textContent).toContain("You took over from cos · 2 changes");
    await user.click(screen.getByTestId("rc-undo-all"));
    expect(api.calls.some((c) => c.method === "rcUndo")).toBe(true);

    // One-shot Allow once attribution shows Undo even when there is no active driver lease.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        lastChange: {
          id: 12,
          actor: "cos",
          isOwner: false,
          oneShot: true,
          summary: "switched theme to light",
          paths: ["settings.theme"],
          at: "2026-12-17T00:00:02Z",
          canUndo: true,
          target: "window",
        },
      }),
    );
    expect(screen.getByTestId("rc-attribution").textContent).toContain("cos switched theme to light");
    expect(screen.getByTestId("rc-undo-one")).toBeTruthy();
  });

  it("manages Remote Control On/Off, revocable allowed bots, and muted bots in Settings", async () => {
    const api = new MockApi();
    api.setProfiles({
      app: { ...api.profiles.app, rc: { enabled: true, allowedBots: ["cos"], mutedBots: ["ops"] } },
    });
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    const dialog = await openSettings(user, "Remote Control");
    expect(within(dialog).getByTestId("rc-allowed-cos")).toBeTruthy();
    expect(within(dialog).getByTestId("rc-muted-ops")).toBeTruthy();

    await user.click(within(dialog).getByTestId("rc-revoke-cos"));
    expect(api.profiles.app.rc.allowedBots).toEqual([]);

    await user.click(within(dialog).getByTestId("rc-unmute-ops"));
    expect(api.profiles.app.rc.mutedBots).toEqual([]);

    await user.click(within(dialog).getByRole("switch", { name: /Allow remote control/i }));
    expect(api.profiles.app.rc.enabled).toBe(false);
  });
});
