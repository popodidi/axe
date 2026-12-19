// @vitest-environment jsdom
/**
 * Regression test: React.memo(MessageView) must not re-render existing messages
 * when the parent chat object's metadata (unread, last_message_id, etc.) changes
 * on incoming live WebSocket messages.
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../shared/api-types";
import { AxeContext } from "../api";
import { createHud, HudContext } from "../hud-store";
import { MockApi } from "../../test/mock-api";
import * as markdownMod from "./markdown";
import { MessageView } from "./message-view";

const sampleMessage: ChatMessage = {
  id: 1,
  chat_id: 7,
  sender: "bot:cos",
  kind: "text",
  text: "Hello **world** with `markdown`",
  refs: [],
  attachments: [],
  reply_to: null,
  edit_of: null,
  cause: null,
  hops: 0,
  flags: {},
  at: "2026-12-19T00:00:00Z",
  client: "test",
  thread: null,
};

describe("MessageView memoization", () => {
  it("skips re-rendering when parent re-renders with same chatId and unchanged message", () => {
    const api = new MockApi();
    const hud = createHud();
    const onOpenThread = vi.fn();
    const onChat = vi.fn();
    const onToggleExpand = vi.fn();
    const onShowQuoted = vi.fn();
    const mdSpy = vi.spyOn(markdownMod, "Markdown");

    const renderWith = (parentRev: number) => (
      <AxeContext.Provider value={api}>
        <HudContext.Provider value={hud}>
          <div data-parent-rev={parentRev}>
            <MessageView
              chatId={7}
              m={sampleMessage}
              me="owner"
              inThread={false}
              readOnly={false}
              canThread={true}
              expanded={false}
              onToggleExpand={onToggleExpand}
              onShowQuoted={onShowQuoted}
              onOpenThread={onOpenThread}
              onChat={onChat}
            />
          </div>
        </HudContext.Provider>
      </AxeContext.Provider>
    );

    const { rerender } = render(renderWith(1));
    const callsAfterMount = mdSpy.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    // Simulate parent re-rendering on live WS arrivals (same chatId, same message reference).
    rerender(renderWith(2));
    rerender(renderWith(3));
    expect(mdSpy.mock.calls.length).toBe(callsAfterMount);
    mdSpy.mockRestore();
  });
});
