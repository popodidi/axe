// @vitest-environment jsdom
/**
 * A chat's first render shows its newest messages only; older ones join a
 * chunk per animation frame, so no single frame renders a long history (the
 * release gate's renderer_loaf_ms). A message arriving meanwhile renders it
 * all at once, and a jump still shows its target at once
 * (chat-thread-jump.test.tsx, reply.test.tsx).
 */
import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const articles = () => [...screen.getByRole("log", { name: "Messages" }).querySelectorAll("article")];

describe("a long chat's first render", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("shows the newest messages first, then older ones a chunk per frame", async () => {
    const api = new MockApi();
    for (let i = 0; i < 60; i++) api.say(1, i % 2 ? "bot:cos" : "owner", `later ${i}`);
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    mountApp(api);
    await eventually(() => expect(articles().length).toBe(20));
    expect(articles().at(-1)?.textContent).toContain("later 59");
    const flush = () => act(() => frames.splice(0).forEach((cb) => cb(performance.now())));
    flush();
    await eventually(() => expect(articles().length).toBe(40));
    for (let i = 0; i < 10 && !articles()[0]?.textContent?.includes("Hello, I am"); i++) flush();
    expect(articles()[0]?.textContent).toContain("Hello, I am");
    expect(articles().at(-1)?.textContent).toContain("later 59");
  });

  it("renders the whole history at once when a message arrives while it fills in", async () => {
    const api = new MockApi();
    for (let i = 0; i < 60; i++) api.say(1, i % 2 ? "bot:cos" : "owner", `later ${i}`);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 0);
    mountApp(api);
    await eventually(() => expect(articles().length).toBe(20));
    act(() => {
      api.say(1, "bot:cos", "just now");
    });
    await eventually(() => expect(articles().at(-1)?.textContent).toContain("just now"));
    expect(articles()[0]?.textContent).toContain("Hello, I am");
  });
});
