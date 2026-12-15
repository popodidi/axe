// The browser lab: the real renderer (canvas + HUD + ChatSurface) on a
// mock `window.axe` (src/test/mock-api.ts), for the Playwright checks of
// what needs a real browser (container queries, focus, reduced motion).
import "@axe-os/ui/styles/brand-tokens.css";
import "@axe-os/ui/styles/accent-tokens.css";
import "@axe-os/ui/styles/app-tokens.css";
import "../../src/renderer/styles/desktop-tokens.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/renderer/app";
import { createHud } from "../../src/renderer/hud-store";
import { MockApi, fakeRecorder } from "../../src/test/mock-api";

const api = new MockApi();
const hud = createHud();
Object.assign(window, { lab: { api, hud } });
createRoot(document.getElementById("root")!).render(<App api={api} hud={hud} recorder={fakeRecorder} />);
