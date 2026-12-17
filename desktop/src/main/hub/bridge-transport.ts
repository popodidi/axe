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
    listBots: () => bridge.listBots(),
    createBot: (b) => bridge.createBot(b),
    listNodes: () => bridge.listNodes(),
    getRuntimes: () => bridge.getRuntimes(),
    addRuntime: (harness) => bridge.addRuntime(harness),
    installRuntime: (harness) => bridge.installRuntime(harness),
    loginRuntime: (name, how) => bridge.loginRuntime(name, how),
    getForm: (id) => bridge.getForm(id),
    submitForm: (id, sealed) => bridge.submitForm(id, sealed),
    getNodeStt: (node) => bridge.nodeStt(node),
    setNodeStt: (node, model) => bridge.setNodeStt(node, model),
    installNodeStt: (node, model) => bridge.nodeSttAction(node, "install", model),
    cancelNodeStt: (node, model) => bridge.nodeSttAction(node, "cancel", model),
    removeNodeStt: (node, model) => bridge.removeNodeStt(node, model),
  };
}
