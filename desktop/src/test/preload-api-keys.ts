/** Every key the preload exposes on `window.axe`. The preload unit test and
 * the Electron E2E both check the real surface against this list, so a new
 * preload function means one edit here. */
export const PRELOAD_API_KEYS = [
  "widgetWindows", "syncWidgetWindow", "onWidgetRequest", "terminal", "onTerminal",
  "blobUrl", "blobText", "htmlFrameUrl", "privacy", "browserAction", "findInView", "onFoundInView", "browserDestroy", "browserMount", "browserNavigate", "browserSetBounds", "browserSetOccluded", "browserSetZoom", "widgetDestroy", "widgetInspect", "widgetLoadManifest", "widgetMount", "widgetSetBounds", "widgetSetOccluded", "cardsPlace", "widgetUpdateConfig", "widgetUpdateEnv", "editMessage", "getDraft", "getState", "getSyncState", "getUiState", "getLayouts", "setLayouts", "getWindowState", "getWorkspace", "hubAction", "hubResync", "hubSetPaused", "hubSubscribe", "hubTouch", "hubUnsubscribe", "listBots", "listChats", "listMessages", "markRead", "networkChanged", "onBrowserEvent", "onChatEvent", "onWidgetEvent", "onHubPatch", "onState", "onSyncState", "onWindowState", "docComment", "openExternal", "copyText", "linkMenu", "openPortal", "resolveRefs", "openThread", "pageChats", "pairChat", "pressButton", "retry", "sendMessage", "setDraft", "setUiState", "setWorkspace", "uploadBlob", "transcribe", "cancelTranscribe", "startLive", "liveAudio", "endLive", "onLiveText", "onWindowClosed",
  "getLocalStt", "onLocalStt", "installLocalStt", "cancelLocalStt", "removeLocalStt", "getNodeStt", "setNodeStt", "installNodeStt", "cancelNodeStt", "removeNodeStt",
  "createBot", "listNodes", "getRuntimes", "addRuntime", "installRuntime", "loginRuntime", "submitForm", "getForm", "getPlacement",
  "getProfiles", "onProfiles", "createProfile", "startSetup", "finishSetup", "pickFolder", "updateProfile", "deleteProfile", "switchProfile", "restartDaemons", "getPairing", "onPairing", "dismissPairing", "connectPairing", "testConnection", "detectLocalServer", "setAppSettings", "revealDir",
  "getCli", "installCli", "repairCli", "copyShellEnv", "copyPathLine",
  "getUpdates", "onUpdates", "checkUpdates", "downloadUpdate", "installUpdate",
  "setViewing", "onOpenTarget", "takeOpenTarget", "onOpenSettings", "onCloseActivePane", "onNewTab", "onChatShortcut", "onSelectTab", "focusHost", "onAppKey", "notificationOffer", "enableNotifications",
  "onRcCall", "rcReply", "rcState", "getRcDrive", "onRcDrive", "rcRespondConsent", "rcTakeOver", "rcTour", "rcResume", "rcUndo", "rcHumanInput", "rcAnswer", "rcAnswerTyping",
  "getNotificationRules", "setNotificationRule", "removeNotificationRule", "setNotificationSink", "openNotificationSettings",
  "telemetry",
] as const;
