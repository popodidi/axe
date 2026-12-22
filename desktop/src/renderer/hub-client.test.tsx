// @vitest-environment jsdom
/**
 * Tests for the renderer's `HubClient` (`useSyncExternalStore`):
 * - Deduplicates identical `ViewSpec`s across mounted components (one IPC subId)
 * - Recovers from sequence gaps (`patch.prevRev !== localRev`) via `hubResync`
 * - Recovers cleanly across profile switch (`hub.reset()`) and remount
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ViewPatch, ViewSpec } from "@axe-os/data-hub";
import { MockApi, chatOf } from "../test/mock-api";
import { eventually } from "../test/render";
import { AxeContext } from "./api";
import { HubActiveContext, hubClientFor, useHubChats, useHubMessages } from "./hub-client";

afterEach(cleanup);

function ChatCount({ label }: { label: string }) {
  const q = useHubChats();
  return <div data-testid={label}>{q.data ? q.data.map((c) => c.title).join(",") : "loading"}</div>;
}

function MessageCount({ chatId }: { chatId: number }) {
  const q = useHubMessages(chatId);
  return <div data-testid="msgs">{q.data ? q.data.map((m) => m.text).join("|") : "loading"}</div>;
}

describe("HubClient (renderer)", () => {
  it("deduplicates identical ViewSpecs across mounted components into one IPC subscription", async () => {
    const api = new MockApi();
    const subSpy = vi.spyOn(api, "hubSubscribe");
    const unsubSpy = vi.spyOn(api, "hubUnsubscribe");

    const { rerender, unmount } = render(
      <AxeContext.Provider value={api}>
        <ChatCount label="a" />
        <ChatCount label="b" />
      </AxeContext.Provider>,
    );

    await eventually(() => expect(screen.getByTestId("a").textContent).toContain("cos"));
    expect(screen.getByTestId("b").textContent).toBe(screen.getByTestId("a").textContent);
    expect(subSpy).toHaveBeenCalledTimes(1);
    expect(hubClientFor(api).activeViewCount).toBe(1);

    // Unmounting one consumer keeps the shared subscription alive
    rerender(
      <AxeContext.Provider value={api}>
        <ChatCount label="a" />
      </AxeContext.Provider>,
    );
    expect(unsubSpy).toHaveBeenCalledTimes(0);
    expect(hubClientFor(api).activeViewCount).toBe(1);

    // Unmounting the last consumer unsubscribes in Main
    unmount();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(hubClientFor(api).activeViewCount).toBe(0);
  });

  it("pauses a view while every component reading it is out of sight, keeping its data", async () => {
    const api = new MockApi();
    const paused = vi.spyOn(api, "hubSetPaused");
    const tree = (a: boolean, b: boolean | null) => (
      <AxeContext.Provider value={api}>
        <HubActiveContext.Provider value={a}>
          <ChatCount label="a" />
        </HubActiveContext.Provider>
        {b !== null && (
          <HubActiveContext.Provider value={b}>
            <ChatCount label="b" />
          </HubActiveContext.Provider>
        )}
      </AxeContext.Provider>
    );
    const last = () => paused.mock.calls.map((c) => c[1]);
    const { rerender } = render(tree(true, null));
    await eventually(() => expect(screen.getByTestId("a").textContent).toContain("cos"));
    expect(last()).toEqual([]);
    rerender(tree(false, null));
    expect(last()).toEqual([true]);
    expect(screen.getByTestId("a").textContent).toContain("cos");
    // Another reader out of sight changes nothing; one on screen resumes the shared view.
    rerender(tree(false, false));
    expect(last()).toEqual([true]);
    rerender(tree(false, true));
    expect(last()).toEqual([true, false]);
    rerender(tree(false, null));
    expect(last()).toEqual([true, false, true]);
    // A reader that mounts on screen resumes it too.
    rerender(tree(false, true));
    expect(last()).toEqual([true, false, true, false]);
  });

  it("detects a sequence gap (prevRev !== localRev) and recovers via hubResync", async () => {
    const api = new MockApi();
    let emitPatch: ((p: ViewPatch) => void) | null = null;
    const origOnPatch = api.onHubPatch.bind(api);
    vi.spyOn(api, "onHubPatch").mockImplementation((cb) => {
      emitPatch = cb;
      return origOnPatch(cb);
    });
    const resyncSpy = vi.spyOn(api, "hubResync");
    let capturedSubId = "";
    const origSub = api.hubSubscribe.bind(api);
    vi.spyOn(api, "hubSubscribe").mockImplementation(async (view: ViewSpec) => {
      const r = await origSub(view);
      if (r.ok) capturedSubId = r.value.subId;
      return r;
    });

    render(
      <AxeContext.Provider value={api}>
        <MessageCount chatId={1} />
      </AxeContext.Provider>,
    );

    await eventually(() => expect(screen.getByTestId("msgs").textContent).toContain("Hello, I am"));
    expect(capturedSubId).not.toBe("");

    // Mutate state in Main, then inject a gapped diff (prevRev = 999) into renderer
    act(() => {
      api.say(1, "bot:cos", "after gap");
    });
    await eventually(() => expect(screen.getByTestId("msgs").textContent).toContain("after gap"));

    act(() => {
      emitPatch?.({
        subId: capturedSubId,
        prevRev: 999,
        rev: 1000,
        kind: "diff",
        data: {
          kind: "chat.messages",
          chatId: 1,
          status: "ready",
          hasMore: false,
          loadingOlder: false,
          error: null,
          upsert: [],
          remove: [],
        },
      });
    });

    await eventually(() => expect(resyncSpy).toHaveBeenCalledWith(capturedSubId));
    expect(screen.getByTestId("msgs").textContent).toContain("after gap");
  });

  it("resets cleanly on profile switch with zero stale chats", async () => {
    const api = new MockApi();
    render(
      <AxeContext.Provider value={api}>
        <ChatCount label="a" />
      </AxeContext.Provider>,
    );
    await eventually(() => expect(screen.getByTestId("a").textContent).toContain("cos"));

    // Simulate profile switch: replace server chats and reset hub
    act(() => {
      api.chats = [chatOf(77, ["owner", "bot:fresh"])];
      api.hub.reset();
    });

    await eventually(() => expect(screen.getByTestId("a").textContent).toBe("fresh"));
  });
});
