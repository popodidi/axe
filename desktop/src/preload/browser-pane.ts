/**
 * Preload for canvas browser panes (`main/browser-views.ts`): the Control
 * Plane's sealing bridge and nothing else (`shared/pane-seal.ts`, task 4269).
 * Every page asks Main once whether it may seal; only the connected server's
 * Control Plane gets `window.axeDesktop.seal`, and Main checks the sender
 * again on every call. No `window.axe`, no hub, no tokens: a page sees one
 * function that turns a form's values into a sealed reply.
 */
import { contextBridge, ipcRenderer } from "electron";
import { PANE_SEAL, PANE_SEAL_ALLOWED, type PaneSealReply } from "../shared/pane-seal";

void ipcRenderer
  .invoke(PANE_SEAL_ALLOWED)
  .then((allowed) => {
    if (allowed !== true) return;
    contextBridge.exposeInMainWorld("axeDesktop", {
      seal: (req: unknown): Promise<PaneSealReply> => ipcRenderer.invoke(PANE_SEAL, req) as Promise<PaneSealReply>,
    });
  })
  .catch(() => {
    /* no bridge: the page falls back to its own sealing or the form page */
  });
