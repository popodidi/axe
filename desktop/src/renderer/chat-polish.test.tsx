// @vitest-environment jsdom
/**
 * The chat polish of task 3669 on the real App and MockApi: the composer's
 * attachment chips (an image shows a thumbnail, any other file its name,
 * remove releases the preview), one bot status for the status line and the
 * Collapsed Pill, the ⌘K activity (working, unread, last activity), the
 * thread pane's remembered width and the scroll-to-latest button; and of
 * task 3697: the thread root scrolls with the replies, then "N replies".
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockApi, botOf } from "../test/mock-api";
import { composerValue, eventually, mountApp, settle } from "../test/render";
import { botState } from "./components/bot-status";
import { ago, cmdkItems } from "./components/cmdk";
import { THREAD_DEFAULT, THREAD_MAX, THREAD_MIN, THREAD_WIDTH_KEY } from "./thread-width";

const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const chips = () => [...document.querySelectorAll<HTMLLIElement>('[aria-label="Attachments"] li')];

function paste(files: File[]) {
  fireEvent.paste(composer(), { clipboardData: { files, types: ["Files"] } });
}

describe("attachment chips", () => {
  let made: string[];
  let revoked: string[];
  beforeEach(() => {
    made = [];
    revoked = [];
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:preview-${made.length}`;
      made.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  });

  it("an image shows a thumbnail, another file its name; remove releases the preview", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());
    paste([new File([new Uint8Array([1, 2])], "shot.png", { type: "image/png" }), new File(["x"], "notes.txt", { type: "text/plain" })]);
    await eventually(() => expect(chips()).toHaveLength(2));
    const [image, file] = chips();
    expect(image.dataset.kind).toBe("image");
    expect(within(image).getByTestId("attachment-thumb").getAttribute("src")).toBe("blob:preview-0");
    expect(image.textContent).toContain("shot.png");
    expect(file.dataset.kind).toBe("file");
    expect(file.querySelector("img")).toBeNull();
    expect(file.textContent).toContain("notes.txt");
    expect(made).toHaveLength(1);
    await eventually(() => expect(chips().every((c) => c.dataset.status === "ready")).toBe(true));
    await app.user.click(screen.getByRole("button", { name: "Remove shot.png" }));
    await eventually(() => expect(chips()).toHaveLength(1));
    expect(revoked).toEqual(["blob:preview-0"]);
    expect(chips()[0].textContent).toContain("notes.txt");
  });

  it("a send clears the chips and releases their previews", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());
    paste([new File([new Uint8Array([1])], "a.jpg", { type: "image/jpeg" })]);
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("ready"));
    fireEvent.keyDown(composer(), { key: "Enter" });
    await eventually(() => expect(chips()).toHaveLength(0));
    expect(revoked).toEqual(["blob:preview-0"]);
  });

  it("clicking an uploaded image or file attachment opens Preview Modal without losing draft or attachments; Cmd+click opens canvas pane; × removes only", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());
    await app.user.type(composer(), "draft note before send");
    paste([
      new File([new Uint8Array([1, 2])], "first.png", { type: "image/png" }),
      new File([new Uint8Array([3, 4])], "second.png", { type: "image/png" }),
      new File(["notes"], "readme.txt", { type: "text/plain" }),
    ]);
    await eventually(() => expect(chips()).toHaveLength(3));
    await eventually(() => expect(chips().every((c) => c.dataset.status === "ready")).toBe(true));

    // Clicking an uploaded non-image file opens the shared Preview Modal (no canvas pane created).
    const [, secondChip, fileChip] = chips();
    await app.user.click(within(fileChip).getByRole("button", { name: "Open readme.txt" }));
    await eventually(() => expect(screen.getByTestId("preview-modal")).toBeTruthy());
    expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "readme.txt" });
    expect(document.querySelector('[data-widget-id]')).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    // Clicking the second image's thumbnail opens the shared Preview Modal (draft & chips preserved).
    await app.user.click(within(secondChip).getByTestId("attachment-thumb"));
    await eventually(() => expect(screen.getByTestId("preview-modal")).toBeTruthy());
    expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "second.png" });
    expect(document.querySelector('[data-widget-id]')).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    expect(composerValue(composer())).toBe("draft note before send");
    expect(chips().map((c) => c.textContent)).toEqual([expect.stringContaining("first.png"), expect.stringContaining("second.png"), expect.stringContaining("readme.txt")]);

    // Clicking the filename on the first image opens Preview Modal; Cmd+click opens axe.blob in canvas pane.
    const firstChip = chips()[0]!;
    await app.user.click(within(firstChip).getByText("first.png"));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "first.png" }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    const firstPreviewBtn = screen.getByRole("button", { name: "Preview first.png" });
    fireEvent.click(firstPreviewBtn, { metaKey: true });
    await eventually(() => expect(document.querySelectorAll('[data-widget-id="axe.blob"]').length).toBe(1));
    expect(screen.queryByTestId("preview-modal")).toBeNull();

    // Clicking × removes only the attachment and never opens another pane or preview modal.
    await app.user.click(screen.getByRole("button", { name: "Remove first.png" }));
    await eventually(() => expect(chips()).toHaveLength(2));
    expect(screen.queryByTestId("preview-modal")).toBeNull();
    expect(document.querySelectorAll('[data-widget-id="axe.blob"]').length).toBe(1);
    expect(revoked).toEqual(["blob:preview-0"]);
    expect(composerValue(composer())).toBe("draft note before send");
  });

  it("works in the thread composer and opens Preview Modal without closing the thread or losing draft", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const msg = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    await app.user.click(within(msg).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(document.querySelector('[data-composer="thread"]')).toBeTruthy());

    const threadBox = document.querySelector<HTMLElement>('[data-composer="thread"]')!;
    await app.user.type(threadBox, "thread draft");
    fireEvent.paste(threadBox, { clipboardData: { files: [new File([new Uint8Array([9])], "thread-img.png", { type: "image/png" })], types: ["Files"] } });
    await eventually(() => expect(screen.getByRole("button", { name: "Preview thread-img.png" })).toBeTruthy());
    await eventually(() => expect(document.querySelector('[data-pane="thread"] [aria-label="Attachments"] li')?.getAttribute("data-status")).toBe("ready"));

    await app.user.click(screen.getByRole("button", { name: "Preview thread-img.png" }));
    await eventually(() => expect(screen.getByTestId("preview-modal")).toBeTruthy());
    expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "thread-img.png" });
    expect(document.querySelector('[data-widget-id]')).toBeNull();
    // Thread pane and draft remain open.
    expect(document.querySelector('[data-pane="thread"]')).toBeTruthy();
    expect(composerValue(threadBox)).toBe("thread draft");
  });

  it("handles uploading, failed upload, and unavailable preview without losing the attachment", async () => {
    const api = new MockApi();
    let resolveUpload!: () => void;
    const origUpload = api.uploadBlob.bind(api);
    api.uploadBlob = async (req) => {
      await new Promise<void>((r) => (resolveUpload = r));
      return origUpload(req);
    };
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // While uploading, clicking the pill previews locally without disturbing upload.
    paste([new File([new Uint8Array([1, 2])], "pending.png", { type: "image/png" })]);
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("uploading"));
    await app.user.click(screen.getByRole("button", { name: "Preview pending.png" }));
    const uploadingDialog = screen.getByRole("dialog", { name: "pending.png" });
    expect(within(uploadingDialog).getByRole("img", { name: "pending.png" }).getAttribute("src")).toBe("blob:preview-0");
    // If the image fails to decode inside the lightbox, fallback is shown and attachment stays.
    fireEvent.error(within(uploadingDialog).getByRole("img", { name: "pending.png" }));
    expect(within(uploadingDialog).getByText("Preview unavailable")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByRole("dialog")).toBeNull());
    resolveUpload();
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("ready"));

    // When URL.createObjectURL is unavailable, the image pill still opens a usable fallback preview.
    const savedCreate = URL.createObjectURL;
    (URL as { createObjectURL?: typeof URL.createObjectURL }).createObjectURL = undefined;
    try {
      paste([new File([new Uint8Array([5])], "no-url.png", { type: "image/png" })]);
      await eventually(() => expect(chips()).toHaveLength(2));
      const noUrlChip = chips()[1]!;
      expect(noUrlChip.dataset.kind).toBe("image");
      expect(within(noUrlChip).getByTestId("attachment-thumb-fallback")).toBeTruthy();
      await app.user.click(screen.getByRole("button", { name: "Preview no-url.png" }));
      const fallbackDialog = screen.getByRole("dialog", { name: "no-url.png" });
      expect(within(fallbackDialog).getByText("Preview unavailable")).toBeTruthy();
      await app.user.click(within(fallbackDialog).getByRole("button", { name: "Close" }));
      await eventually(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(chips()).toHaveLength(2);
    } finally {
      URL.createObjectURL = savedCreate;
    }
  });
});

describe("bot status", () => {
  it("maps the chat status to one state", () => {
    expect(botState("working")).toBe("working");
    expect(botState("queued")).toBe("waiting");
    expect(botState("archived")).toBe("archived");
    expect(botState("idle")).toBe("idle");
    expect(botState(undefined)).toBe("idle");
  });

  it("the status line reads the live bot state and spins only while working (no HUD pill)", async () => {
    const api = new MockApi();
    mountApp(api);
    const line = () => screen.getByTestId("bot-status");
    await eventually(() => expect(line().dataset.state).toBe("idle"));
    expect(screen.queryByTestId("hud-pill")).toBeNull();
    expect(screen.queryByTestId("pill-status")).toBeNull();
    const mark = line().querySelector("[data-working-glyph]")!;
    expect(mark.hasAttribute("data-swinging")).toBe(false);
    // The header no longer carries the working state.
    expect(document.querySelector("header [data-working-glyph]")).toBeNull();
    api.chats[0] = { ...api.chats[0], status: "working" };
    act(() => api.hubTouch("chats", { force: true }));
    await eventually(() => expect(line().dataset.state).toBe("working"));
    expect(line().textContent).toContain("Working…");
    // One mark for every state; it swings only for work, and finishes the swing it is in.
    expect(line().querySelector("[data-working-glyph]")).toBe(mark);
    expect(mark.hasAttribute("data-swinging")).toBe(true);
    api.chats[0] = { ...api.chats[0], status: "queued" };
    act(() => api.hubTouch("chats", { force: true }));
    await eventually(() => expect(line().textContent).toContain("Waiting to start"));
    expect(line().dataset.state).toBe("waiting");
    expect(line().querySelector("[data-working-glyph]")).toBe(mark);
    expect(mark.hasAttribute("data-swinging")).toBe(true);
    fireEvent.animationIteration(mark);
    expect(mark.hasAttribute("data-swinging")).toBe(false);
  });

  it("follows a run live on context_state_changed alone (task 3719)", async () => {
    const api = new MockApi();
    const chat = api.chats[0];
    api.chats[0] = { ...chat, status: "queued" };
    mountApp(api);
    const line = () => screen.getByTestId("bot-status");
    await eventually(() => expect(line().textContent).toContain("Waiting to start"));
    const changed = () => act(() => api.emit({ type: "context_state_changed", chat_id: chat.id, bot: "cos", context: `axe_chat:${chat.id}` }));
    // The run starts: the server's frame, no reload.
    api.chats[0] = { ...api.chats[0], status: "working" };
    changed();
    await eventually(() => expect(line().textContent).toContain("Working…"));
    // The run ends.
    api.chats[0] = { ...api.chats[0], status: "idle" };
    changed();
    await eventually(() => expect(line().textContent).toContain("Idle"));
  });
});

describe("⌘K activity", () => {
  it("carries working, unread and last activity per row", () => {
    const api = new MockApi();
    const now = Date.parse("2026-12-15T12:00:00Z");
    api.chats[0] = { ...api.chats[0], status: "working", unread: 2, updated_at: "2026-12-15T11:55:00Z" };
    const items = cmdkItems(api.chats, "owner", [botOf("new", { live_run: 7 })]);
    const cos = items.find((i) => i.label === "cos")!;
    expect(cos).toMatchObject({ state: "working", unread: 2, hint: "Bot" });
    expect(ago(cos.at, now)).toBe("5m");
    expect(items.find((i) => i.hint === "Read-only")).toMatchObject({ unread: 0 });
    expect(items.find((i) => i.bot === "new")).toMatchObject({ state: "working", at: null });
    expect(ago("2026-12-13T12:00:00Z", now)).toBe("2d");
    expect(ago("2026-12-15T09:00:00Z", now)).toBe("3h");
    expect(ago("2026-12-15T11:59:40Z", now)).toBe("now");
    expect(ago(null, now)).toBe("");
  });

  it("shows the working glyph and the unread count in the row", async () => {
    const api = new MockApi();
    api.chats[0] = { ...api.chats[0], status: "working", unread: 3 };
    mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const row = (await screen.findAllByRole("option")).find((o) => o.querySelector("span")?.textContent === "cos")!;
    expect(row.querySelector("[data-working-glyph]")).toBeTruthy();
    expect(within(row).getByLabelText("3 unread").textContent).toBe("3");
  });
});

describe("thread pane width", () => {
  afterEach(() => localStorage.clear());

  async function openThread(api: MockApi) {
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const msg = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    await app.user.click(within(msg).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(screen.getByTestId("thread-resizer")).toBeTruthy());
    return app;
  }

  it("keys move it within the limits and the width is kept for the next start", async () => {
    const api = new MockApi();
    await openThread(api);
    const sep = screen.getByTestId("thread-resizer");
    expect(sep.getAttribute("aria-valuenow")).toBe(String(THREAD_DEFAULT));
    fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(sep.getAttribute("aria-valuenow")).toBe(String(THREAD_DEFAULT + 16));
    expect(localStorage.getItem(THREAD_WIDTH_KEY)).toBe(String(THREAD_DEFAULT + 16));
    fireEvent.keyDown(sep, { key: "End" });
    expect(sep.getAttribute("aria-valuenow")).toBe(String(THREAD_MAX));
    fireEvent.keyDown(sep, { key: "Home" });
    fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(sep.getAttribute("aria-valuenow")).toBe(String(THREAD_MIN));
    expect(screen.getByTestId("chat-surface").style.getPropertyValue("--thread-chosen")).toBe(`${THREAD_MIN}px`);
    // A restart reads it back.
    await openThread(new MockApi());
    expect(screen.getByTestId("thread-resizer").getAttribute("aria-valuenow")).toBe(String(THREAD_MIN));
    fireEvent.doubleClick(screen.getByTestId("thread-resizer"));
    expect(screen.getByTestId("thread-resizer").getAttribute("aria-valuenow")).toBe(String(THREAD_DEFAULT));
  });

  it("a stored width out of range is clamped", async () => {
    localStorage.setItem(THREAD_WIDTH_KEY, "5000");
    await openThread(new MockApi());
    expect(screen.getByTestId("thread-resizer").getAttribute("aria-valuenow")).toBe(String(THREAD_MAX));
  });
});

describe("thread root and separator", () => {
  afterEach(() => localStorage.clear());

  it("the root is the first message in the thread's scroll, then one N-replies row", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const msg = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    const rootId = msg.dataset.messageId;
    await app.user.click(within(msg).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(screen.getByRole("log", { name: "Thread messages" })).toBeTruthy());
    const log = () => screen.getByRole("log", { name: "Thread messages" });
    // No replies yet: the root, then the empty note, no separator.
    await eventually(() => expect(log().querySelector("article")?.dataset.messageId).toBe(rootId));
    expect(screen.queryByTestId("thread-replies")).toBeNull();
    expect(log().textContent).toContain("No replies yet");
    // Nothing outside the scroll repeats the root (no pinned block).
    const pane = document.querySelector('[data-pane="thread"]')!;
    expect(pane.querySelector("blockquote")).toBeNull();
    expect([...pane.querySelectorAll("article")].every((a) => log().contains(a))).toBe(true);

    // A draft until the first send (task 3826), which creates the thread.
    expect(api.chats.some((c) => c.kind === "thread")).toBe(false);
    const box = document.querySelector<HTMLElement>('[data-composer="thread"]')!;
    await app.user.type(box, "first reply{Enter}");
    await eventually(() => expect(screen.getByRole("separator", { name: "1 reply" })).toBeTruthy());
    const thread = api.chats.find((c) => c.kind === "thread")!;
    act(() => void api.say(thread.id, "bot:cos", "second reply"));
    await eventually(() => expect(screen.getByRole("separator", { name: "2 replies" })).toBeTruthy());
    const column = log().firstElementChild!;
    const kids = [...column.children];
    expect(kids.map((k) => (k.tagName === "ARTICLE" ? (k as HTMLElement).dataset.messageId : k.getAttribute("role")))).toEqual([
      rootId,
      "separator",
      expect.any(String),
      expect.any(String),
    ]);
    expect(kids[2].textContent).toContain("first reply");
    expect(kids[3].textContent).toContain("second reply");
    expect(column.querySelectorAll('[data-testid="thread-replies"]')).toHaveLength(1);
    // The root has no Reply in thread action inside the thread.
    expect(within(kids[0] as HTMLElement).queryByRole("button", { name: "Reply in thread" })).toBeNull();
  });
});

describe("scroll to the latest", () => {
  it("appears scrolled up, counts what arrives, and returns to the end", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const log = screen.getByRole("log", { name: "Messages" });
    // jsdom has no layout: fake a tall list scrolled to the top.
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 400 });
    log.scrollTop = 0;
    fireEvent.scroll(log);
    const button = await screen.findByRole("button", { name: "Scroll to the latest message" });
    act(() => void api.say(1, "bot:cos", "one more"));
    await settle();
    await eventually(() => expect(screen.getByRole("button", { name: /^1 new message, scroll to the latest/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /scroll to the latest/ }));
    expect(log.scrollTop).toBe(2000);
    await eventually(() => expect(screen.queryByRole("button", { name: /scroll to the latest/ })).toBeNull());
    expect(button.isConnected).toBe(false);
  });
});
