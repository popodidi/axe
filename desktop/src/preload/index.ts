/**
 * The preload: exposes `window.axe` (shared/ipc.ts `AxeApi`) and nothing
 * else. Never `ipcRenderer` itself, Node, URLs or tokens.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { ViewPatch } from "@axe-os/data-hub";
import type { BridgeEvent } from "../shared/frames";
import { CH, blobUrl, type AxeApi, type ConnState, type SettingsSection } from "../shared/ipc";
import type { PairingRequest, ProfilesState } from "../shared/profiles";
type ChatTarget = { chatId: number; threadId: number | null };
import type { UpdateState } from "../shared/updates";
import type { RcDriveView, RcUiCall } from "../shared/rc";

const listen = <T>(channel: string, cb: (v: T) => void) => {
  const fn = (_e: unknown, v: T) => cb(v);
  ipcRenderer.on(channel, fn);
  return () => void ipcRenderer.removeListener(channel, fn);
};

const api: AxeApi = {
  getState: () => ipcRenderer.invoke(CH.getState),
  onState: (cb) => listen<ConnState>(CH.state, cb),
  onChatEvent: (cb) => listen<BridgeEvent>(CH.event, cb),
  hubSubscribe: (view) => ipcRenderer.invoke(CH.hubSubscribe, view),
  hubUnsubscribe: (subId) => ipcRenderer.send(CH.hubUnsubscribe, subId),
  hubSetPaused: (subId, paused) => ipcRenderer.send(CH.hubSetPaused, subId, paused),
  hubTouch: (scope, opts) => ipcRenderer.send(CH.hubTouch, scope, opts),
  hubAction: (action) => ipcRenderer.invoke(CH.hubAction, action),
  hubResync: (subId) => ipcRenderer.invoke(CH.hubResync, subId),
  onHubPatch: (cb) => listen<ViewPatch>(CH.hubPatch, cb),
  getWorkspace: () => ipcRenderer.invoke(CH.getWorkspace),
  setWorkspace: (state) => ipcRenderer.send(CH.setWorkspace, state),
  retry: () => ipcRenderer.invoke(CH.retry),
  listChats: () => ipcRenderer.invoke(CH.listChats),
  pageChats: (q) => ipcRenderer.invoke(CH.pageChats, q),
  pairChat: (bot) => ipcRenderer.invoke(CH.pairChat, bot),
  listBots: () => ipcRenderer.invoke(CH.listBots),
  createBot: (bot) => ipcRenderer.invoke(CH.createBot, bot),
  listNodes: () => ipcRenderer.invoke(CH.listNodes),
  getRuntimes: () => ipcRenderer.invoke(CH.getRuntimes),
  addRuntime: (harness) => ipcRenderer.invoke(CH.addRuntime, harness),
  installRuntime: (target) => ipcRenderer.invoke(CH.installRuntime, target),
  loginRuntime: (name, how) => ipcRenderer.invoke(CH.loginRuntime, name, how),
  submitForm: (form, sealed) => ipcRenderer.invoke(CH.submitForm, form, sealed),
  getForm: (form) => ipcRenderer.invoke(CH.getForm, form),
  listMessages: (chatId, q) => ipcRenderer.invoke(CH.listMessages, chatId, q),
  sendMessage: (m) => ipcRenderer.invoke(CH.sendMessage, m),
  editMessage: (chatId, msgId, body) => ipcRenderer.invoke(CH.editMessage, chatId, msgId, body),
  openThread: (chatId, msgId) => ipcRenderer.invoke(CH.openThread, chatId, msgId),
  pressButton: (chatId, msgId, data, key) => ipcRenderer.invoke(CH.pressButton, chatId, msgId, data, key),
  markRead: (chatId, seq) => ipcRenderer.invoke(CH.markRead, chatId, seq),
  uploadBlob: (f) => ipcRenderer.invoke(CH.uploadBlob, f),
  getDraft: (chatId) => ipcRenderer.invoke(CH.getDraft, chatId),
  setDraft: (chatId, text) => ipcRenderer.send(CH.setDraft, chatId, text),
  resolveRefs: (refs) => ipcRenderer.invoke(CH.resolveRefs, refs),
  transcribe: (a) => ipcRenderer.invoke(CH.transcribe, a),
  cancelTranscribe: () => ipcRenderer.invoke(CH.cancelTranscribe),
  getLocalStt: () => ipcRenderer.invoke(CH.getLocalStt),
  onLocalStt: (cb) => listen<null>(CH.localStt, () => cb()),
  installLocalStt: (m) => ipcRenderer.invoke(CH.installLocalStt, m),
  cancelLocalStt: (m) => ipcRenderer.invoke(CH.cancelLocalStt, m),
  removeLocalStt: (m) => ipcRenderer.invoke(CH.removeLocalStt, m),
  getNodeStt: (n) => ipcRenderer.invoke(CH.getNodeStt, n),
  setNodeStt: (n, m) => ipcRenderer.invoke(CH.setNodeStt, n, m),
  installNodeStt: (n, m) => ipcRenderer.invoke(CH.installNodeStt, n, m),
  cancelNodeStt: (n, m) => ipcRenderer.invoke(CH.cancelNodeStt, n, m),
  removeNodeStt: (n, m) => ipcRenderer.invoke(CH.removeNodeStt, n, m),
  openPortal: (ref) => ipcRenderer.invoke(CH.openPortal, ref),
  openExternal: (url) => ipcRenderer.invoke(CH.openExternal, url),
  copyText: (text) => ipcRenderer.invoke(CH.copyText, text),
  blobUrl,
  getProfiles: () => ipcRenderer.invoke(CH.getProfiles),
  onProfiles: (cb) => listen<ProfilesState>(CH.profiles, cb),
  createProfile: (p, activate) => ipcRenderer.invoke(CH.createProfile, p, activate),
  updateProfile: (id, patch) => ipcRenderer.invoke(CH.updateProfile, id, patch),
  deleteProfile: (id, o) => ipcRenderer.invoke(CH.deleteProfile, id, o),
  switchProfile: (id) => ipcRenderer.invoke(CH.switchProfile, id),
  restartDaemons: () => ipcRenderer.invoke(CH.restartDaemons),
  getPairing: () => ipcRenderer.invoke(CH.getPairing),
  onPairing: (cb) => listen<PairingRequest>(CH.pairing, cb),
  dismissPairing: () => ipcRenderer.invoke(CH.dismissPairing),
  connectPairing: (o) => ipcRenderer.invoke(CH.connectPairing, o),
  testConnection: (t) => ipcRenderer.invoke(CH.testConnection, t),
  detectLocalServer: (listen) => ipcRenderer.invoke(CH.detectLocalServer, listen),
  setAppSettings: (patch) => ipcRenderer.invoke(CH.setAppSettings, patch),
  revealDir: (id, part) => ipcRenderer.invoke(CH.revealDir, id, part),
  getCli: () => ipcRenderer.invoke(CH.getCli),
  installCli: (o) => ipcRenderer.invoke(CH.installCli, o),
  repairCli: (o) => ipcRenderer.invoke(CH.repairCli, o),
  copyShellEnv: (id) => ipcRenderer.invoke(CH.copyShellEnv, id),
  copyPathLine: () => ipcRenderer.invoke(CH.copyPathLine),
  getUpdates: () => ipcRenderer.invoke(CH.getUpdates),
  onUpdates: (cb) => listen<UpdateState>(CH.updates, cb),
  checkUpdates: () => ipcRenderer.invoke(CH.checkUpdates),
  downloadUpdate: () => ipcRenderer.invoke(CH.downloadUpdate),
  installUpdate: () => ipcRenderer.invoke(CH.installUpdate),
  setViewing: (chatIds) => ipcRenderer.send(CH.setViewing, chatIds),
  onOpenChat: (cb) => listen<ChatTarget>(CH.openChat, cb),
  onOpenSettings: (cb) => listen<SettingsSection>(CH.openSettings, cb),
  onRcCall: (cb) => listen<{ id: number; call: RcUiCall }>(CH.rcCall, (v) => cb(v.id, v.call)),
  rcReply: (id, reply) => ipcRenderer.send(CH.rcReply, id, reply),
  rcState: (patch) => ipcRenderer.send(CH.rcState, patch),
  getRcDrive: () => ipcRenderer.invoke(CH.rcGetDrive),
  onRcDrive: (cb) => listen<RcDriveView>(CH.rcDrive, cb),
  rcRespondConsent: (id, decision) => ipcRenderer.invoke(CH.rcRespondConsent, id, decision),
  rcTakeOver: () => ipcRenderer.invoke(CH.rcTakeOver),
  rcResume: () => ipcRenderer.invoke(CH.rcResume),
  rcUndo: (changeId) => ipcRenderer.invoke(CH.rcUndo, changeId),
  rcHumanInput: () => ipcRenderer.send(CH.rcHumanInput),
  notificationOffer: () => ipcRenderer.invoke(CH.notificationOffer),
  enableNotifications: () => ipcRenderer.invoke(CH.enableNotifications),
  getNotificationRules: () => ipcRenderer.invoke(CH.getNotificationRules),
  setNotificationRule: (rule) => ipcRenderer.invoke(CH.setNotificationRule, rule),
  removeNotificationRule: (target) => ipcRenderer.invoke(CH.removeNotificationRule, target),
  setNotificationSink: (change) => ipcRenderer.invoke(CH.setNotificationSink, change),
  openNotificationSettings: () => ipcRenderer.invoke(CH.openNotificationSettings),
};

contextBridge.exposeInMainWorld("axe", api);
