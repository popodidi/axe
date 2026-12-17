// @vitest-environment jsdom
/**
 * A message sent while the chat socket is half-open (after a sleep, before
 * the bridge notices) shows in the lane from the send reply, and the socket's
 * copy of it, when it comes, does not show it twice.
 */
import { fireEvent } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const composer = () => document.querySelector<HTMLTextAreaElement>('[data-pane="primary"] textarea[data-composer="primary"]')!;
const shown = (text: string) => [...document.querySelectorAll("[data-pane=\"primary\"] [data-message-id]")].filter((a) => a.textContent?.includes(text));

describe("sending with a dead chat socket", () => {
  it("shows the sent message from the reply, once", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());
    api.deaf = true;
    await app.user.type(composer(), "after the nap");
    fireEvent.keyDown(composer(), { key: "Enter" });
    await eventually(() => expect(shown("after the nap")).toHaveLength(1));
    // The bridge reconnects and replays it.
    api.deaf = false;
    const sent = api.calls.filter((c) => c.method === "sendMessage");
    expect(sent).toHaveLength(1);
    const chat = (sent[0].args[0] as { chatId: number }).chatId;
    const m = api.messages.get(chat)!.at(-1)!;
    api.emit({ type: "message", chat_id: chat, message: structuredClone(m) });
    await new Promise((r) => setTimeout(r, 50));
    expect(shown("after the nap")).toHaveLength(1);
  });
});
