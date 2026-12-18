// @vitest-environment jsdom
/**
 * Long sent message collapsing (task 3905): short messages stay unchanged,
 * overflowing text renders behind Show more / Show less with full-text copy,
 * decision buttons / attachments / refs remain reachable, incidental updates
 * preserve expansion, and switching chats resets it.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { COLLAPSE_HYSTERESIS, FALLBACK_COLLAPSE_CAP } from "./components/message-view";

const LONG_PROSE = Array.from(
  { length: 24 },
  (_, i) => `Section ${i + 1}: synthetic release handoff notes covering rollout checks, rollback steps and metrics verification.`,
).join("\n\n");

function mockScrollHeight(el: HTMLElement, height: number) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: height });
}

describe("long message collapsing", () => {
  afterEach(() => localStorage.clear());

  it("leaves short messages unchanged and collapses overflowing messages with Show more / Show less", async () => {
    const api = new MockApi();
    const shortMsg = api.say(1, "bot:cos", "Short status update: canary is green.");
    const longMsg = api.say(1, "bot:cos", LONG_PROSE, {
      refs: ["task:42"],
      buttons: [
        ["Approve", "approve"],
        ["Hold", "hold"],
      ],
      attachments: [{ sha256: "a".repeat(64), name: "rollout-summary.md", mime: "text/markdown", size: 2048 }],
    });

    const app = mountApp(api);
    await eventually(() => expect(document.querySelector(`[data-message-id="${longMsg.id}"]`)).toBeTruthy());

    const shortEl = document.querySelector<HTMLElement>(`[data-message-id="${shortMsg.id}"]`)!;
    const longEl = document.querySelector<HTMLElement>(`[data-message-id="${longMsg.id}"]`)!;
    const shortContent = within(shortEl).getByTestId("message-text-content");
    const longContent = within(longEl).getByTestId("message-text-content");

    mockScrollHeight(shortContent, FALLBACK_COLLAPSE_CAP + COLLAPSE_HYSTERESIS - 10);
    mockScrollHeight(longContent, FALLBACK_COLLAPSE_CAP + COLLAPSE_HYSTERESIS + 320);
    act(() => void window.dispatchEvent(new Event("resize")));

    // Short message has no toggle or fade.
    expect(within(shortEl).queryByTestId("message-expand-toggle")).toBeNull();
    expect(within(shortEl).queryByTestId("message-text-fade")).toBeNull();

    // Long message collapses with fade and accessible Show more control.
    const toggle = await within(longEl).findByTestId("message-expand-toggle");
    expect(toggle.textContent).toContain("Show more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(longContent.id);
    expect(within(longEl).getByTestId("message-text-clip").dataset.collapsed).toBe("true");
    expect(within(longEl).getByTestId("message-text-fade")).toBeTruthy();

    // Attachments, ref cards and bot decision buttons stay outside the clipped container and reachable.
    const clip = within(longEl).getByTestId("message-text-clip");
    const approveBtn = within(longEl).getByRole("button", { name: "Approve" });
    const downloadLink = within(longEl).getByRole("link", { name: "Download" });
    expect(clip.contains(approveBtn)).toBe(false);
    expect(clip.contains(downloadLink)).toBe(false);
    expect(approveBtn.hasAttribute("disabled")).toBe(false);

    // Copy message copies the full original text while collapsed.
    await app.user.click(within(longEl).getByRole("button", { name: "Copy" }));
    expect(api.clipboard[0]).toBe(LONG_PROSE);

    // Expand via Show more -> Show less, fade disappears, full text remains intact.
    await app.user.click(toggle);
    expect(toggle.textContent).toContain("Show less");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(longEl).getByTestId("message-text-clip").dataset.collapsed).toBeUndefined();
    expect(within(longEl).queryByTestId("message-text-fade")).toBeNull();

    // Re-collapse via Show less.
    await app.user.click(toggle);
    expect(toggle.textContent).toContain("Show more");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(longEl).getByTestId("message-text-clip").dataset.collapsed).toBe("true");
  });

  it("preserves expansion across incidental updates and resets on chat switch", async () => {
    const api = new MockApi();
    const longMsg = api.say(1, "bot:cos", LONG_PROSE);
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector(`[data-message-id="${longMsg.id}"]`)).toBeTruthy());

    const getLongEl = () => document.querySelector<HTMLElement>(`[data-message-id="${longMsg.id}"]`)!;
    mockScrollHeight(within(getLongEl()).getByTestId("message-text-content"), 900);
    act(() => void window.dispatchEvent(new Event("resize")));

    const toggle = await within(getLongEl()).findByTestId("message-expand-toggle");
    await app.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Incidental updates: another message arrives, a reaction is added, and the message text updates live.
    act(() => {
      api.say(1, "bot:cos", "Follow-up note.");
      longMsg.text = `${LONG_PROSE}\n\nAppended streaming update.`;
      longMsg.flags = { reactions: { owner: "👍" } };
      api.emit({ type: "message_updated", chat_id: 1, message: structuredClone(longMsg) });
    });
    await eventually(() => expect(getLongEl().textContent).toContain("Appended streaming update."));
    expect(within(getLongEl()).getByTestId("message-expand-toggle").getAttribute("aria-expanded")).toBe("true");

    // Switch to another chat (ops, chat 2) and back to cos (chat 1): expansion resets per chat view.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const opsRow = (await screen.findAllByRole("option")).find((o) => o.textContent?.includes("ops"))!;
    await app.user.click(opsRow);
    await eventually(() => expect(screen.getByRole("button", { name: /Switch chat \(current: ops\)/ })).toBeTruthy());

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const cosRow = (await screen.findAllByRole("option")).find((o) => o.textContent?.includes("cos"))!;
    await app.user.click(cosRow);
    await eventually(() => expect(document.querySelector(`[data-message-id="${longMsg.id}"]`)).toBeTruthy());

    mockScrollHeight(within(getLongEl()).getByTestId("message-text-content"), 900);
    act(() => void window.dispatchEvent(new Event("resize")));
    const resetToggle = await within(getLongEl()).findByTestId("message-expand-toggle");
    expect(resetToggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("editing a collapsed own message opens the full unclipped editor", async () => {
    const api = new MockApi();
    const ownLong = api.say(1, "owner", LONG_PROSE);
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector(`[data-message-id="${ownLong.id}"]`)).toBeTruthy());

    const el = document.querySelector<HTMLElement>(`[data-message-id="${ownLong.id}"]`)!;
    mockScrollHeight(within(el).getByTestId("message-text-content"), 900);
    act(() => void window.dispatchEvent(new Event("resize")));
    await within(el).findByTestId("message-expand-toggle");

    await app.user.click(within(el).getByRole("button", { name: "More actions" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Edit" }));

    const editor = within(el).getByRole("textbox", { name: "Edit message" }) as HTMLTextAreaElement;
    expect(editor.value).toBe(LONG_PROSE);
    expect(within(el).queryByTestId("message-text-clip")).toBeNull();
  });
});
