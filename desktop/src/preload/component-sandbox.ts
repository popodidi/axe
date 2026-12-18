/**
 * Minimal preload script for sandboxed Tier-2 generated component `WebContentsView`s.
 *
 * Exposes ZERO `window.axe` APIs, ZERO `ipcRenderer`, ZERO Node globals, and
 * ZERO credentials. Its sole job is to transfer the host-authorized `MessagePort`
 * from Main into the sandboxed page once the bootstrap script signals readiness.
 */
import { ipcRenderer } from "electron";

let pendingPort: MessagePort | null = null;
let pageReady = false;

function deliverPort() {
  if (!pendingPort || !pageReady) return;
  const port = pendingPort;
  pendingPort = null;
  window.postMessage({ type: "__axe_component_port__" }, "*", [port]);
}

ipcRenderer.on("axe:component-port", (event) => {
  const port = event.ports?.[0];
  if (!port) return;
  pendingPort = port;
  deliverPort();
});

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const data = event.data as { type?: unknown } | null;
  if (data?.type === "__axe_sandbox_ready__") {
    pageReady = true;
    deliverPort();
  }
});
