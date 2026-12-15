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

// Dark by default; light follows the system until Settings (PR 2) stores a choice.
if (matchMedia("(prefers-color-scheme: light)").matches) document.documentElement.dataset.theme = "light";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={window.axe} />
  </StrictMode>,
);
