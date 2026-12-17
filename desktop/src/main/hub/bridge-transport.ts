/**
 * Adapts Electron Main's `ClientBridge` to `@axe-os/data-hub`'s `AxeTransport`.
 * Keeps `ClientBridge` as the sole HTTP/WS owner with credentials isolated in Main.
 */
import type { AxeTransport } from "@axe-os/data-hub";
import type { ClientBridge } from "../client/client-bridge";

export function bridgeTransport(bridge: ClientBridge): AxeTransport {
  return {
    listChats: () => bridge.listChats(),
    pageChats: (q) => bridge.pageChats(q),
    listMessages: (chatId, q) => bridge.listMessages(chatId, q),
    resolveRefs: (refs) => bridge.resolveRefs(refs),
    sendMessage: (m) => bridge.sendMessage(m),
    editMessage: (chatId, msgId, body) => bridge.editMessage(chatId, msgId, body),
    pressButton: (chatId, msgId, data, idempotencyKey) => bridge.pressButton(chatId, msgId, data, idempotencyKey),
    openThread: (chatId, msgId) => bridge.openThread(chatId, msgId),
    pairChat: (bot) => bridge.pairChat(bot),
    markRead: (chatId, seq) => bridge.markRead(chatId, seq),
  };
}
