import "@axe-os/ui/styles/brand-tokens.css";
import "@axe-os/ui/styles/accent-tokens.css";
import "@axe-os/ui/styles/app-tokens.css";
import "./styles/desktop-tokens.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { AxeApi } from "../shared/ipc";
import { App } from "./app";

declare global {
  interface Window {
    axe: AxeApi;
  }
}

// Before the first paint: the system theme. Settings' choice (Axe Desktop → General) applies once profiles load.
if (matchMedia("(prefers-color-scheme: light)").matches) document.documentElement.dataset.theme = "light";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={window.axe} />
  </StrictMode>,
);
