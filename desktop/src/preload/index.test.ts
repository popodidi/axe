/** The preload exposes `window.axe` and nothing else: no ipcRenderer, no
 * Node, no way to name an arbitrary channel. */
import { describe, expect, it, vi } from "vitest";

const exposed: Record<string, unknown> = {};
const invoke = vi.fn(async () => ({ ok: true, value: null }));
const send = vi.fn();
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (k: string, v: unknown) => void (exposed[k] = v) },
  ipcRenderer: { invoke, send, on: vi.fn(), removeListener: vi.fn() },
}));

describe("preload", () => {
  it("exposes only the typed API", async () => {
    await import("./index");
    expect(Object.keys(exposed)).toEqual(["axe"]);
    const api = exposed.axe as Record<string, (...a: unknown[]) => unknown>;
    expect(Object.keys(api).sort()).toEqual(
      ["blobUrl", "browserAction", "browserDestroy", "browserMount", "browserNavigate", "browserSetBounds", "browserSetOccluded", "browserSetZoom", "componentDestroy", "componentInspect", "componentLoadManifest", "componentMount", "componentSetBounds", "componentSetOccluded", "componentUpdateConfig", "componentUpdateEnv", "editMessage", "getDraft", "getState", "getUiState", "getWindowState", "getWorkspace", "hubAction", "hubResync", "hubSetPaused", "hubSubscribe", "hubTouch", "hubUnsubscribe", "listBots", "listChats", "listMessages", "markRead", "onBrowserEvent", "onChatEvent", "onComponentEvent", "onHubPatch", "onState", "onWindowState", "openExternal", "copyText", "openPortal", "resolveRefs", "openThread", "pageChats", "pairChat", "pressButton", "retry", "sendMessage", "setDraft", "setUiState", "setWorkspace", "uploadBlob", "transcribe", "cancelTranscribe",
       "getLocalStt", "onLocalStt", "installLocalStt", "cancelLocalStt", "removeLocalStt", "getNodeStt", "setNodeStt", "installNodeStt", "cancelNodeStt", "removeNodeStt",
       "createBot", "listNodes", "getRuntimes", "addRuntime", "installRuntime", "loginRuntime", "submitForm", "getForm", "getPlacement",
       "getProfiles", "onProfiles", "createProfile", "updateProfile", "deleteProfile", "switchProfile", "restartDaemons", "getPairing", "onPairing", "dismissPairing", "connectPairing", "testConnection", "detectLocalServer", "setAppSettings", "revealDir",
       "getCli", "installCli", "repairCli", "copyShellEnv", "copyPathLine",
       "getUpdates", "onUpdates", "checkUpdates", "downloadUpdate", "installUpdate",
       "setViewing", "onOpenChat", "onOpenSettings", "onCloseActivePane", "onNewTab", "onChatShortcut", "onSelectTab", "focusHost", "onAppKey", "notificationOffer", "enableNotifications",
       "onRcCall", "rcReply", "rcState", "getRcDrive", "onRcDrive", "rcRespondConsent", "rcTakeOver", "rcResume", "rcUndo", "rcHumanInput",
       "getNotificationRules", "setNotificationRule", "removeNotificationRule", "setNotificationSink", "openNotificationSettings"].sort(),
    );
    for (const v of Object.values(api)) expect(typeof v).toBe("function");
    await api.sendMessage({ chatId: 1, text: "x", attachments: [], idempotencyKey: "k" });
    expect(invoke).toHaveBeenCalledWith("axe:send-message", { chatId: 1, text: "x", attachments: [], idempotencyKey: "k" });
    expect(api.blobUrl("a".repeat(64))).toBe(`axe-blob://blob/${"a".repeat(64)}`);
  });
});
