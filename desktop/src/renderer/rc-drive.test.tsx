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

    // Watching: neutral pill and one ring around the window.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        watcher: { run: 7, bot: "cos", state: "watching", reason: "", since: "2026-12-17T00:00:00Z", changes: 0 },
        looking: true,
      }),
    );
    const watchingPill = screen.getByTestId("rc-drive-pill");
    expect(watchingPill.getAttribute("data-tone")).toBe("watching");
    expect(watchingPill.textContent).toContain("cos · Watching");
    expect(watchingPill.getAttribute("title")).toContain("cos can see this window (read only)");
    expect(watchingPill.getAttribute("aria-label")).toContain("cos can see this window (read only)");
    expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe("watching");

    // Driving: active frame, compact driving pill with detail in tooltip/aria-label, attribution bar with Undo.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        driver: { run: 7, bot: "cos", state: "driving", reason: "", since: "2026-12-17T00:00:00Z", changes: 1 },
        lastChange: {
          id: 11,
          actor: "cos",
          isOwner: false,
          summary: "opened the chat at the side",
          paths: ["companion.form"],
          at: "2026-12-17T00:00:01Z",
          canUndo: true,
          target: "companion",
        },
      }),
    );
    expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe("driving");
    const drivingPill = screen.getByTestId("rc-drive-pill");
    expect(drivingPill.textContent).toMatch(/^cos/);
    expect(drivingPill.getAttribute("title")).toContain("cos is controlling this window · opened the chat at the side");
    expect(drivingPill.getAttribute("aria-label")).toContain("cos is controlling this window · opened the chat at the side");
    expect(screen.getByTestId("rc-attribution").textContent).toBe("opened the chat at the side");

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

    // Paused: dim ring, Resume button.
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
          summary: "switched to the light theme",
          paths: ["settings.theme"],
          at: "2026-12-17T00:00:02Z",
          canUndo: true,
          target: "window",
        },
      }),
    );
    expect(screen.getByTestId("rc-attribution").textContent).toBe("switched to the light theme");
    expect(screen.getByTestId("rc-attribution").parentElement!.title).toBe("cos switched to the light theme");
    expect(screen.getByTestId("rc-undo-one")).toBeTruthy();
    expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe("idle");
  });

  it("handles Watching frame precedence, transitions, Stop/⌘. cleanup, and owner CLI semantics", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    const frame = () => screen.getByTestId("rc-drive-frame");
    const watcher = { run: 10, bot: "cos", state: "watching" as const, reason: "", since: "2026-12-19T00:00:00Z", changes: 0 };
    const driving = { run: 11, bot: "ops", state: "driving" as const, reason: "", since: "2026-12-19T00:00:01Z", changes: 1 };
    const paused = { ...driving, state: "paused" as const };

    // Idle at rest.
    expect(frame().getAttribute("data-state")).toBe("idle");
    expect(screen.queryByTestId("rc-drive-pill")).toBeNull();

    // Watching activates frame + neutral pill; Stop button calls rcTakeOver.
    act(() => api.setRcDrive({ ...EMPTY_RC_DRIVE, watcher, looking: true }));
    expect(frame().getAttribute("data-state")).toBe("watching");
    expect(screen.getByTestId("rc-drive-pill").getAttribute("data-tone")).toBe("watching");
    await user.click(screen.getByTestId("rc-stop"));
    expect(api.calls.some((c) => c.method === "rcTakeOver")).toBe(true);

    // ⌘. also works while watching.
    api.calls.length = 0;
    await user.keyboard("{Control>}.{/Control}");
    expect(api.calls.some((c) => c.method === "rcTakeOver")).toBe(true);

    // Driving takes precedence over Watching when both are present.
    act(() => api.setRcDrive({ ...EMPTY_RC_DRIVE, driver: driving, watcher, looking: true }));
    expect(frame().getAttribute("data-state")).toBe("driving");
    expect(screen.getByTestId("rc-drive-pill").getAttribute("data-tone")).toBe("driving");

    // Paused takes precedence over Watching when both are present.
    act(() => api.setRcDrive({ ...EMPTY_RC_DRIVE, driver: paused, watcher, looking: true }));
    expect(frame().getAttribute("data-state")).toBe("paused");
    expect(screen.getByTestId("rc-drive-pill").getAttribute("data-tone")).toBe("paused");

    // Driver ends while watcher remains -> transitions cleanly back to Watching.
    act(() => api.setRcDrive({ ...EMPTY_RC_DRIVE, watcher, looking: true }));
    expect(frame().getAttribute("data-state")).toBe("watching");
    expect(screen.getByTestId("rc-drive-pill").getAttribute("data-tone")).toBe("watching");

    // Last watcher departs / run ends / disconnect / expiry -> idle, no stale frame or pill.
    act(() => api.setRcDrive(EMPTY_RC_DRIVE));
    expect(frame().getAttribute("data-state")).toBe("idle");
    expect(screen.queryByTestId("rc-drive-pill")).toBeNull();

    // Taken over clears the frame even while the 10 s taken_over pill is visible.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        takenOver: { bot: "cos", run: 10, changes: 0, canUndoAll: false, until: Date.now() + 10_000 },
      }),
    );
    expect(frame().getAttribute("data-state")).toBe("idle");
    expect(screen.getByTestId("rc-drive-pill").getAttribute("data-tone")).toBe("taken_over");

    // Owner CLI writes never activate the watching/driving frame or bot pill.
    act(() =>
      api.setRcDrive({
        ...EMPTY_RC_DRIVE,
        lastChange: {
          id: 21,
          actor: "owner",
          isOwner: true,
          summary: "opened the chat at the side",
          paths: ["companion.form"],
          at: "2026-12-19T00:00:02Z",
          canUndo: true,
          target: "companion",
        },
      }),
    );
    expect(frame().getAttribute("data-state")).toBe("idle");
    expect(screen.queryByTestId("rc-drive-pill")).toBeNull();
    expect(screen.getByTestId("rc-attribution").textContent).toBe("opened the chat at the side");
    expect(screen.getByTestId("rc-attribution").parentElement!.title).toBe("You (CLI) opened the chat at the side");
  });

  it("keeps the pill when the ring rests, and lights the ring again on the next look", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const watcher = { run: 10, bot: "cos", state: "watching" as const, reason: "", since: "2026-12-19T00:00:00Z", changes: 0 };
    for (const [looking, state] of [[true, "watching"], [false, "resting"], [true, "watching"]] as const) {
      act(() => api.setRcDrive({ ...EMPTY_RC_DRIVE, watcher, looking }));
      expect(screen.getByTestId("rc-drive-frame").getAttribute("data-state")).toBe(state);
      expect(screen.getByTestId("rc-drive-pill").textContent).toContain("cos · Watching");
    }
  });

  it("shows one ring in every chat form, and flashes the ring only for a change to the window itself", async () => {
    const api = new MockApi();
    const { hud } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const driver = { run: 11, bot: "ops", state: "driving" as const, reason: "", since: "2026-12-19T00:00:01Z", changes: 1 };
    let id = 100;
    const change = (target: "companion" | "window", paneIds?: string[]) => {
      id += 1;
      act(() =>
        api.setRcDrive({
          ...EMPTY_RC_DRIVE,
          driver,
          lastChange: { id, actor: "ops", isOwner: false, summary: "changed it", paths: [], at: "2026-12-19T00:00:02Z", canUndo: false, target, ...(paneIds ? { paneIds } : {}) },
        }),
      );
      return {
        ring: screen.getByTestId("rc-drive-frame").hasAttribute("data-flash"),
        chat: screen.getByTestId("hud-card").hasAttribute("data-rc-flash"),
      };
    };
    for (const form of ["side", "full", "hidden"] as const) {
      act(() => hud.getState().setForm(form));
      expect(screen.getAllByTestId("rc-drive-frame")).toHaveLength(1);
      expect(change("window")).toEqual({ ring: true, chat: false });
      expect(change("window", ["pane_1"])).toEqual({ ring: false, chat: false });
      // Only the docked chat is one panel of several.
      expect(change("companion")).toEqual({ ring: form !== "side", chat: form === "side" });
    }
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
