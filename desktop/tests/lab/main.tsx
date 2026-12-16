// The browser lab: the real renderer (canvas + HUD + ChatSurface) on a
// mock `window.axe` (src/test/mock-api.ts), for the Playwright checks of
// what needs a real browser (container queries, focus, reduced motion).
// `?state=d`: onboarding State (d), bots on the server but no chat yet.
// `?state=setup`: no bot and no node online yet (a remote server; the
// spec connects one through `window.lab.api`), then Step 1 with a mock
// node that signs forms and opens sealed replies.
import "@axe-os/ui/styles/brand-tokens.css";
import "@axe-os/ui/styles/accent-tokens.css";
import "@axe-os/ui/styles/app-tokens.css";
import "../../src/renderer/styles/desktop-tokens.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/renderer/app";
import { createHud } from "../../src/renderer/hud-store";
import { MockApi, botOf, fakeRecorder } from "../../src/test/mock-api";

const state = new URLSearchParams(location.search).get("state");
const api = new MockApi(new Map(), state !== "d" && state !== "setup");
if (state === "d") api.bots = [botOf("cos"), botOf("axe-os", { agent: "codex-1" }), botOf("ops", { state: "paused" }), botOf("old", { archived: true })];
if (state === "setup") {
  api.setProfiles({
    profiles: [{ id: "remote", name: "axe.example.com", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} }],
    activation: { activeId: "remote", phase: "ready", server: "remote", node: "off" },
  });
  api.setConn({ host: "axe.example.com" });
  api.nodes = [];
  api.runtimes = [];
  api.notInstalled = new Set(["opencode"]);
}
const hud = createHud();
Object.assign(window, { lab: { api, hud } });
createRoot(document.getElementById("root")!).render(<App api={api} hud={hud} recorder={fakeRecorder} />);
