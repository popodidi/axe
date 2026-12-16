// The browser lab: the real renderer (canvas + HUD + ChatSurface) on a
// mock `window.axe` (src/test/mock-api.ts), for the Playwright checks of
// what needs a real browser (container queries, focus, reduced motion).
// `?state=d`: onboarding State (d), bots on the server but no chat yet.
import "@axe-os/ui/styles/brand-tokens.css";
import "@axe-os/ui/styles/accent-tokens.css";
import "@axe-os/ui/styles/app-tokens.css";
import "../../src/renderer/styles/desktop-tokens.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/renderer/app";
import { createHud } from "../../src/renderer/hud-store";
import { MockApi, botOf, fakeRecorder } from "../../src/test/mock-api";

const stateD = new URLSearchParams(location.search).get("state") === "d";
const api = new MockApi(new Map(), !stateD);
if (stateD) api.bots = [botOf("cos"), botOf("axe-os", { agent: "codex-1" }), botOf("ops", { state: "paused" }), botOf("old", { archived: true })];
const hud = createHud();
Object.assign(window, { lab: { api, hud } });
createRoot(document.getElementById("root")!).render(<App api={api} hud={hud} recorder={fakeRecorder} />);
