/**
 * Adapts Electron Main's `ClientBridge` to `@axe-os/data-hub`'s `AxeTransport`.
 * Keeps `ClientBridge` as the sole HTTP/WS owner with credentials isolated in Main.
 */
import type { AxeTransport } from "@axe-os/data-hub";
import type { ClientBridge } from "../client/client-bridge";

export function bridgeTransport(bridge: ClientBridge): AxeTransport {
  return {
    listChats: (signal) => bridge.listChats(signal),
    pageChats: (q, signal) => bridge.pageChats(q, signal),
    listMessages: (chatId, q, signal) => bridge.listMessages(chatId, q, signal),
    resolveRefs: (refs, signal) => bridge.resolveRefs(refs, signal),
    searchResources: (q, signal) => bridge.searchResources(q, signal),
    sendMessage: (m) => bridge.sendMessage(m),
    editMessage: (chatId, msgId, body) => bridge.editMessage(chatId, msgId, body),
    pressButton: (chatId, msgId, data, idempotencyKey) => bridge.pressButton(chatId, msgId, data, idempotencyKey),
    openThread: (chatId, msgId) => bridge.openThread(chatId, msgId),
    startThread: (m) => bridge.startThread(m),
    updateChat: (chatId, body) => bridge.updateChat(chatId, body),
    pairChat: (bot) => bridge.pairChat(bot),
    markRead: (chatId, seq) => bridge.markRead(chatId, seq),
    listBots: (signal) => bridge.listBots(signal),
    createBot: (b) => bridge.createBot(b),
    listNodes: (signal) => bridge.listNodes(signal),
    getRuntimes: (signal) => bridge.getRuntimes(signal),
    addRuntime: (harness) => bridge.addRuntime(harness),
    installRuntime: (harness) => bridge.installRuntime(harness),
    loginRuntime: (name, how) => bridge.loginRuntime(name, how),
    getForm: (id, signal) => bridge.getForm(id, signal),
    submitForm: (id, sealed) => bridge.submitForm(id, sealed),
    getNodeStt: (node, signal) => bridge.nodeStt(node, signal),
    setNodeStt: (node, model) => bridge.setNodeStt(node, model),
    installNodeStt: (node, model) => bridge.nodeSttAction(node, "install", model),
    cancelNodeStt: (node, model) => bridge.nodeSttAction(node, "cancel", model),
    removeNodeStt: (node, model) => bridge.removeNodeStt(node, model),
    getDoc: (path, version, signal) => bridge.getDoc(path, version, signal),
    getDocLog: (path, signal) => bridge.getDocLog(path, signal),
    listDocs: (prefix, signal) => bridge.listDocs(prefix, signal),
    getDocComments: (path, version, signal) => bridge.getDocComments(path, version, signal),
    getBlobMeta: (sha256, signal) => bridge.getBlobMeta(sha256, signal),
    getTask: (taskId, signal) => bridge.getTask(taskId, signal),
    getTaskEvents: (taskId, signal) => bridge.getTaskEvents(taskId, signal),
    listTaskRuns: (taskId, signal) => bridge.listTaskRuns(taskId, signal),
    getRunLog: (runId, q, signal) => bridge.getRunLog(runId, q, signal),
    getRunMeta: (runId, signal) => bridge.getRunMeta(runId, signal),
    listTasks: (opts, signal) => bridge.listTasks(opts, signal),
    listRuns: (q, signal) => bridge.listRuns(q, signal),
    listBotRuns: (q, signal) => bridge.listBotRuns(q, signal),
    listAsks: (q, signal) => bridge.listAsks(q, signal),
    listTunnels: (signal) => bridge.listTunnels(signal),
    getTunnel: (tunnelId, signal) => bridge.getTunnel(tunnelId, signal),
    getStats: (metric, q, signal) => bridge.getStats(metric, q, signal),
  };
}
