/**
 * The preload: exposes `window.axe` (shared/ipc.ts `AxeApi`) and nothing
 * else. Never `ipcRenderer` itself, Node, URLs or tokens.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { BridgeEvent } from "../shared/frames";
import { CH, blobUrl, type AxeApi, type ConnState } from "../shared/ipc";

const listen = <T>(channel: string, cb: (v: T) => void) => {
  const fn = (_e: unknown, v: T) => cb(v);
  ipcRenderer.on(channel, fn);
  return () => void ipcRenderer.removeListener(channel, fn);
};

const api: AxeApi = {
  getState: () => ipcRenderer.invoke(CH.getState),
  onState: (cb) => listen<ConnState>(CH.state, cb),
  onChatEvent: (cb) => listen<BridgeEvent>(CH.event, cb),
  retry: () => ipcRenderer.invoke(CH.retry),
  listChats: () => ipcRenderer.invoke(CH.listChats),
  pairChat: (bot) => ipcRenderer.invoke(CH.pairChat, bot),
  listMessages: (chatId, q) => ipcRenderer.invoke(CH.listMessages, chatId, q),
  sendMessage: (m) => ipcRenderer.invoke(CH.sendMessage, m),
  editMessage: (chatId, msgId, body) => ipcRenderer.invoke(CH.editMessage, chatId, msgId, body),
  openThread: (chatId, msgId) => ipcRenderer.invoke(CH.openThread, chatId, msgId),
  pressButton: (chatId, msgId, data, key) => ipcRenderer.invoke(CH.pressButton, chatId, msgId, data, key),
  markRead: (chatId, seq) => ipcRenderer.invoke(CH.markRead, chatId, seq),
  uploadBlob: (f) => ipcRenderer.invoke(CH.uploadBlob, f),
  getDraft: (chatId) => ipcRenderer.invoke(CH.getDraft, chatId),
  setDraft: (chatId, text) => ipcRenderer.send(CH.setDraft, chatId, text),
  openPortal: (ref) => ipcRenderer.invoke(CH.openPortal, ref),
  openExternal: (url) => ipcRenderer.invoke(CH.openExternal, url),
  blobUrl,
};

contextBridge.exposeInMainWorld("axe", api);
