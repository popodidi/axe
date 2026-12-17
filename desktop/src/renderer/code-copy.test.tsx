// @vitest-environment jsdom
/**
 * Task 3828 on the real App and MockApi: a fenced code block's Copy puts the
 * block's exact text (every line, `$` kept, no trailing newline) on the
 * clipboard through Main (`copyText`), never `navigator.clipboard`, which
 * Main's permission handler refuses in Electron; "Copied" shows only after
 * Main took it. The message's own Copy goes the same way.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const BLOCK = 'export AXE_SERVER="http://127.0.0.1:8790"\necho "$AXE_SERVER" && cd "$HOME/axe"\nfor f in $(ls); do echo "$f costs $5"; done';
const TEXT = "Run this:\n\n```sh\n" + BLOCK + "\n```\n";

const article = (t: string) => [...screen.getByRole("log", { name: "Messages" }).querySelectorAll<HTMLElement>("article")].find((a) => a.textContent?.includes(t));

/** The code block's own Copy (the message bar has one too). */
const blockCopy = (msg: HTMLElement) => within(msg.querySelector("pre")!.parentElement!).getByRole("button", { name: "Copy" });

async function ready() {
  const api = new MockApi();
  const app = mountApp(api);
  await eventually(() => expect(article("Hello, I am")).toBeTruthy());
  const m = api.say(1, "bot:cos", TEXT);
  act(() => api.emit({ type: "message", chat_id: 1, message: structuredClone(m) }));
  await eventually(() => expect(article("Run this:")).toBeTruthy());
  return { api, app, msg: article("Run this:")! };
}

describe("code block Copy", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("writes the block's exact multi-line text, $ included, through Main and shows Copied", async () => {
    const writeText = vi.fn(async () => {
      throw new DOMException("Write permission denied.", "NotAllowedError");
    });
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { api, app, msg } = await ready();
    const copy = blockCopy(msg);
    await app.user.click(copy);
    await eventually(() => expect(api.clipboard[0]).toBe(BLOCK));
    expect(api.clipboard).toHaveLength(1);
    expect(writeText).not.toHaveBeenCalled();
    await eventually(() => expect(copy.textContent).toBe("Copied"));
    // Back to Copy after 1.5 s.
    await waitFor(() => expect(copy.textContent).toBe("Copy"), { timeout: 3000 });
  });

  it("shows no Copied when Main refuses the copy", async () => {
    const { api, app, msg } = await ready();
    api.failing.set("copyText", { status: 404, error: "No clipboard in this build" });
    const copy = blockCopy(msg);
    await app.user.click(copy);
    await eventually(() => expect(api.calls.some((c) => c.method === "copyText")).toBe(true));
    expect(copy.textContent).toBe("Copy");
    expect(api.clipboard).toEqual([]);
  });

  it("the message's Copy sends the whole message text the same way", async () => {
    const { api, app, msg } = await ready();
    await app.user.click(within(within(msg).getByRole("toolbar", { name: "Message actions" })).getByRole("button", { name: "Copy" }));
    await eventually(() => expect(api.clipboard[0]).toBe(TEXT));
  });
});
