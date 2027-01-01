// @vitest-environment jsdom
/**
 * Task 3821 on the real App and MockApi: a message's Reply (a quote reply
 * in the same chat, beside Reply in thread). The composer shows a
 * "Replying to" chip that × and Esc cancel; the send carries `replyTo`;
 * the sent message, and a bot's message with `reply_to` (`axe chat send
 * --reply-to`), render a quote of the original that scrolls to it on click,
 * with placeholders for a deleted original and one not loaded yet.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../shared/api-types";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { snippetOf } from "@axe-os/client-core";

const messages = () => [...screen.getByRole("log", { name: "Messages" }).querySelectorAll<HTMLElement>("article")];
const byText = (t: string) => messages().find((a) => a.textContent?.includes(t));
const composer = () => document.querySelector<HTMLElement>('[data-composer="primary"]')!;
const sends = (api: MockApi) => api.calls.filter((c) => c.method === "sendMessage").map((c) => c.args[0] as { text: string; replyTo?: number });

async function ready() {
  const api = new MockApi();
  const app = mountApp(api);
  await eventually(() => expect(byText("Hello, I am")).toBeTruthy());
  return { api, app };
}

describe("Reply", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("sits beside Reply in thread, quotes the message in the composer, and sends a reply that renders the quote", async () => {
    const { api, app } = await ready();
    const hello = byText("Hello, I am")!;
    const bar = within(hello).getByRole("toolbar", { name: "Message actions" });
    const names = within(bar)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label"));
    expect(names.indexOf("Reply") + 1).toBe(names.indexOf("Reply in thread"));

    await app.user.click(within(hello).getByRole("button", { name: "Reply" }));
    const chip = await screen.findByTestId("reply-chip");
    expect(chip.textContent).toContain("Replying to cos");
    expect(chip.textContent).toContain("Hello, I am");
    // The composer takes focus: type and send.
    await eventually(() => expect(document.activeElement).toBe(composer()));
    await app.user.keyboard("Sounds good{Enter}");

    await eventually(() => expect(byText("Sounds good")).toBeTruthy());
    expect(sends(api).at(-1)).toMatchObject({ text: "Sounds good", replyTo: Number(hello.dataset.messageId) });
    expect(screen.queryByTestId("reply-chip")).toBeNull();
    const quote = within(byText("Sounds good")!).getByTestId("reply-quote");
    const bubble = within(byText("Sounds good")!).getByTestId("message-bubble");
    expect(quote.textContent).toContain("cos");
    expect(quote.textContent).toContain("Hello, I am");
    expect(bubble.contains(quote)).toBe(false);
    expect(quote.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The next message is a plain one.
    await app.user.type(composer(), "And another{Enter}");
    await eventually(() => expect(byText("And another")).toBeTruthy());
    expect(sends(api).at(-1)?.replyTo).toBeUndefined();
    expect(within(byText("And another")!).queryByTestId("reply-quote")).toBeNull();
  });

  it("is cancelled by × and by Esc, which leaves the HUD open; a cancelled reply sends a plain message", async () => {
    const { api, app } = await ready();
    const hud = screen.getByTestId("hud");
    const mode = hud.dataset.form;
    await app.user.click(within(byText("Hello, I am")!).getByRole("button", { name: "Reply" }));
    await app.user.click(await screen.findByRole("button", { name: "Cancel reply" }));
    expect(screen.queryByTestId("reply-chip")).toBeNull();
    expect(document.activeElement).toBe(composer());

    await app.user.click(within(byText("Hello, I am")!).getByRole("button", { name: "Reply" }));
    await screen.findByTestId("reply-chip");
    fireEvent.keyDown(composer(), { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("reply-chip")).toBeNull());
    expect(hud.dataset.form).toBe(mode);

    await app.user.type(composer(), "plain{Enter}");
    await eventually(() => expect(byText("plain")).toBeTruthy());
    expect(sends(api).at(-1)?.replyTo).toBeUndefined();
  });

  it("is dropped when another chat opens, and a failed send keeps it", async () => {
    const { api, app } = await ready();
    await app.user.click(within(byText("Hello, I am")!).getByRole("button", { name: "Reply" }));
    await screen.findByTestId("reply-chip");
    api.failing.set("sendMessage", { status: 500, error: "boom" });
    await app.user.type(composer(), "try{Enter}");
    await eventually(() => expect(screen.getByRole("alert").textContent).toContain("boom"));
    expect(screen.getByTestId("reply-chip")).toBeTruthy();
    act(() => app.hud.getState().setChat(2));
    await eventually(() => expect(screen.queryByTestId("reply-chip")).toBeNull());
    expect(app.hud.getState().reply).toBeNull();
  });

  it("renders a bot's reply_to as the same quote; a click scrolls to the original and marks it", async () => {
    const { api } = await ready();
    const hello = byText("Hello, I am")!;
    act(() => {
      api.say(1, "owner", "Can you check the deploy?");
      api.say(1, "bot:cos", "Done, it is green.", { replyTo: Number(hello.dataset.messageId) });
    });
    await eventually(() => expect(byText("Done, it is green.")).toBeTruthy());
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    const quote = within(byText("Done, it is green.")!).getByTestId("reply-quote");
    expect(quote.textContent).toContain("Hello, I am");
    fireEvent.click(quote);
    await eventually(() => expect(byText("Hello, I am")?.dataset.flash).toBe("true"));
    expect(scrolled).toContain(byText("Hello, I am"));
  });

  it("shows a placeholder for a deleted original, and for one not loaded, whose click loads older history until it is there", async () => {
    const { api, app } = await ready();
    const hello = byText("Hello, I am")!;
    const helloId = Number(hello.dataset.messageId);
    // Deleted: the quote says so.
    let ok!: ChatMessage;
    act(() => {
      const gone = api.say(1, "owner", "never mind");
      ok = api.say(1, "bot:cos", "ok", { replyTo: gone.id });
    });
    await eventually(() => expect(byText("never mind")).toBeTruthy());
    await app.user.click(within(byText("never mind")!).getByRole("button", { name: "More actions" }));
    await app.user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
    await app.user.click(await screen.findByRole("button", { name: "Delete" }));
    const okQuote = () => within(messages().find((a) => a.dataset.messageId === String(ok.id))!).getByTestId("reply-quote");
    await eventually(() => expect(okQuote().textContent).toContain("Message deleted"));
    expect(okQuote().dataset.missing).toBe("true");

    // Not loaded: a reply far past the original, on a fresh latest page only.
    act(() => {
      for (let i = 0; i < 250; i++) api.say(1, i % 2 ? "bot:cos" : "owner", `later ${i}`);
      api.say(1, "bot:cos", "About your first question", { replyTo: helloId });
      api.hub.reset();
    });
    await eventually(() => expect(byText("About your first question")).toBeTruthy());
    expect(byText("Hello, I am")).toBeUndefined();
    const quote = within(byText("About your first question")!).getByTestId("reply-quote");
    expect(quote.textContent).toBe("Earlier message");
    expect(quote.dataset.missing).toBe("true");
    Element.prototype.scrollIntoView = vi.fn();
    fireEvent.click(quote);
    await eventually(() => expect(byText("Hello, I am")?.dataset.flash).toBe("true"));
    // Loaded now: the quote shows the original.
    expect(within(byText("About your first question")!).getByTestId("reply-quote").textContent).toContain("Hello, I am");
  });

  it("works in a thread too, into the thread's composer; closing the thread drops it", async () => {
    const { api, app } = await ready();
    await app.user.click(within(byText("Hello, I am")!).getByRole("button", { name: "Reply in thread" }));
    const pane = await screen.findByRole("region", { name: "Thread" });
    // The root belongs to the main chat: no Reply on it in the pane.
    await eventually(() => expect(pane.querySelector("article")).toBeTruthy());
    expect(within(pane.querySelector("article")!).queryByRole("button", { name: "Reply" })).toBeNull();
    // A draft (task 3826): the first send creates the thread.
    await app.user.type(pane.querySelector<HTMLElement>("[data-composer-input]")!, "first in thread{Enter}");
    await eventually(() => expect(app.hud.getState().threadId).not.toBeNull());
    const inPane = () => [...pane.querySelectorAll<HTMLElement>("article")].find((a) => a.textContent?.includes("first in thread"));
    await eventually(() => expect(inPane()).toBeTruthy());
    await app.user.click(within(inPane()!).getByRole("button", { name: "Reply" }));
    const chip = await within(pane).findByTestId("reply-chip");
    expect(chip.textContent).toContain("first in thread");
    expect(document.querySelector('[data-pane="primary"] [data-testid="reply-chip"]')).toBeNull();
    await app.user.keyboard("threaded answer{Enter}");
    await eventually(() => expect(sends(api).at(-1)).toMatchObject({ text: "threaded answer", replyTo: Number(inPane()!.dataset.messageId) }));

    await app.user.click(within(inPane()!).getByRole("button", { name: "Reply" }));
    await within(pane).findByTestId("reply-chip");
    await app.user.click(screen.getByRole("button", { name: "Close thread" }));
    await eventually(() => expect(app.hud.getState().reply).toBeNull());
  });

  it("drops a thread quote reply when the thread is archived so Escape closes the pane", async () => {
    const { app } = await ready();
    await app.user.click(within(byText("Hello, I am")!).getByRole("button", { name: "Reply in thread" }));
    const pane = await screen.findByRole("region", { name: "Thread" });
    const threadBox = () => document.querySelector<HTMLElement>('[data-composer="thread"]')!;
    await eventually(() => expect(threadBox()).toBeTruthy());
    await app.user.type(threadBox(), "first in thread{Enter}");
    const inPane = () => [...pane.querySelectorAll<HTMLElement>("article")].find((a) => a.textContent?.includes("first in thread"));
    await eventually(() => expect(inPane()).toBeTruthy());

    await app.user.click(within(inPane()!).getByRole("button", { name: "Reply" }));
    await within(pane).findByTestId("reply-chip");
    expect(app.hud.getState().reply).not.toBeNull();

    await app.user.click(await within(pane).findByTestId("thread-archive-btn"));
    await within(pane).findByTestId("thread-archived-badge");
    await eventually(() => expect(app.hud.getState().reply).toBeNull());

    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByRole("region", { name: "Thread" })).toBeNull());
  });
});

describe("snippetOf", () => {
  const m = (o: Partial<ChatMessage>): ChatMessage =>
    ({ id: 1, chat_id: 1, sender: "bot:cos", kind: "text", text: "", refs: [], attachments: [], reply_to: null, edit_of: null, cause: null, hops: 0, flags: {}, at: "", client: "", ...o }) as ChatMessage;

  it("is one line of plain text, capped", () => {
    expect(snippetOf(m({ text: "**Deploy** `v2`\n\n- see [the doc](https://x)" }))).toBe("Deploy v2 - see the doc");
    expect(snippetOf(m({ text: "a".repeat(400) })).length).toBe(140);
  });

  it("names attachments, presses, forms and deletes", () => {
    expect(snippetOf(m({ attachments: [{ sha256: "b".repeat(64), name: "s.png", mime: "image/png" }] }))).toBe("Photo");
    expect(snippetOf(m({ attachments: [{ sha256: "b".repeat(64), name: "a.pdf", mime: "application/pdf" }, { sha256: "c".repeat(64), name: "b.pdf" }] }))).toBe("a.pdf and 1 more");
    expect(snippetOf(m({ kind: "button", text: "ok", flags: { press: { message: 2, data: "ok", label: "Approve" } } }))).toBe("Pressed Approve");
    expect(snippetOf(m({ text: "x", flags: { deleted: true } }))).toBe("Message deleted");
  });
});
