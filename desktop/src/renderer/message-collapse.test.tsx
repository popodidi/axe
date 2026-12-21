// @vitest-environment jsdom
/**
 * Long sent message collapsing (tasks 3905, 3965): short messages stay unchanged,
 * overflowing text and attachment/image galleries render behind Show more / Show less
 * with full-text copy, decision buttons and refs remain reachable outside the clip,
 * async image loads and attachment updates re-evaluate without collapsing expanded
 * messages, and switching chats resets expansion.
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
    expect(within(longEl).getByTestId("message-text-fade").dataset.shown).toBe("true");

    // Ref cards and bot decision buttons stay outside the clipped container and reachable;
    // attachments are included in the collapsible content so tall galleries are height-capped too.
    const clip = within(longEl).getByTestId("message-text-clip");
    const approveBtn = within(longEl).getByRole("button", { name: "Approve" });
    const downloadLink = within(longEl).getByRole("link", { name: "Download" });
    expect(clip.contains(approveBtn)).toBe(false);
    expect(clip.contains(downloadLink)).toBe(true);
    expect(approveBtn.hasAttribute("disabled")).toBe(false);

    // Copy message copies the full original text while collapsed.
    await app.user.click(within(longEl).getByRole("button", { name: "Copy" }));
    expect(api.clipboard[0]).toBe(LONG_PROSE);

    // Expand via Show more -> Show less, fade disappears, full text remains intact.
    await app.user.click(toggle);
    expect(toggle.textContent).toContain("Show less");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(longEl).getByTestId("message-text-clip").dataset.collapsed).toBeUndefined();
    // The fade stays mounted and fades out (CSS opacity) with the height animation.
    expect(within(longEl).getByTestId("message-text-fade").dataset.shown).toBeUndefined();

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

  it("collapses image-only and mixed image-heavy messages after async image load and preserves expansion", async () => {
    const api = new MockApi();
    const gallery = Array.from({ length: 6 }, (_, i) => ({
      sha256: `${i + 1}`.repeat(64),
      name: `shot-${i + 1}.png`,
      mime: "image/png",
      size: 4096,
    }));
    const imageOnly = api.say(1, "owner", "", { attachments: gallery });
    const mixed = api.say(1, "bot:cos", "Short caption above six mockups.", {
      attachments: gallery,
      buttons: [["Approve", "approve"]],
    });

    const app = mountApp(api);
    await eventually(() => expect(document.querySelector(`[data-message-id="${mixed.id}"]`)).toBeTruthy());

    const imgOnlyEl = document.querySelector<HTMLElement>(`[data-message-id="${imageOnly.id}"]`)!;
    const mixedEl = document.querySelector<HTMLElement>(`[data-message-id="${mixed.id}"]`)!;
    const imgOnlyContent = within(imgOnlyEl).getByTestId("message-text-content");
    const mixedContent = within(mixedEl).getByTestId("message-text-content");

    // Before images load, content is short: no toggle yet.
    mockScrollHeight(imgOnlyContent, 80);
    mockScrollHeight(mixedContent, 120);
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(within(imgOnlyEl).queryByTestId("message-expand-toggle")).toBeNull();
    expect(within(mixedEl).queryByTestId("message-expand-toggle")).toBeNull();

    // After images finish loading, total rendered height exceeds the cap: both collapse.
    mockScrollHeight(imgOnlyContent, FALLBACK_COLLAPSE_CAP + COLLAPSE_HYSTERESIS + 480);
    mockScrollHeight(mixedContent, FALLBACK_COLLAPSE_CAP + COLLAPSE_HYSTERESIS + 560);
    fireEvent.load(within(imgOnlyEl).getByAltText("shot-1.png"));
    fireEvent.load(within(mixedEl).getByAltText("shot-1.png"));

    const imgToggle = await within(imgOnlyEl).findByTestId("message-expand-toggle");
    const mixedToggle = await within(mixedEl).findByTestId("message-expand-toggle");
    expect(imgToggle.textContent).toContain("Show more");
    expect(mixedToggle.textContent).toContain("Show more");

    // Decision button stays outside the clipped region and enabled.
    const approveBtn = within(mixedEl).getByRole("button", { name: "Approve" });
    expect(within(mixedEl).getByTestId("message-text-clip").contains(approveBtn)).toBe(false);
    expect(approveBtn.hasAttribute("disabled")).toBe(false);

    // Expanding persists across subsequent image loads and message updates.
    await app.user.click(imgToggle);
    expect(imgToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.load(within(imgOnlyEl).getByAltText("shot-6.png"));
    expect(within(imgOnlyEl).getByTestId("message-expand-toggle").getAttribute("aria-expanded")).toBe("true");
  });
});
