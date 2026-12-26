import "@axe-os/ui/styles/brand-tokens.css";
import "@axe-os/ui/styles/accent-tokens.css";
import "@axe-os/ui/styles/app-tokens.css";
import "./styles/desktop-tokens.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { AxeApi } from "../shared/ipc";
import { renderWidgetWindow } from "./canvas/widget-window";
import { App } from "./app";
import { keepError, reactErrorNote, watchWindow } from "./telemetry";

declare global {
  interface Window {
    axe: AxeApi;
  }
}

// Before the first paint: the system theme. Settings' choice (Axe Desktop → General) applies once profiles load.
if (matchMedia("(prefers-color-scheme: light)").matches) document.documentElement.dataset.theme = "light";

// First, so no other listener hides an event from it.
if (!window.axe.onWindowWidget) watchWindow(window.axe);

const root = createRoot(document.getElementById("root")!, {
  onCaughtError: (e) => {
    console.error(e);
    if (window.axe.onWindowWidget) return;
    window.axe.telemetry(reactErrorNote(e));
    keepError(window.axe, e);
  },
});
if (window.axe.onWindowWidget) renderWidgetWindow(root, window.axe);
else root.render(
  <StrictMode>
    <App api={window.axe} />
  </StrictMode>,
);
