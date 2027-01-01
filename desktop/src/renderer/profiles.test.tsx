// @vitest-environment jsdom
/**
 * The profile UI in the real renderer on a MockApi: the New Profile dialog
 * (Local vs Remote, the collapsed local-node toggle, a connection test
 * that saves nothing on failure), the top-right Profile Switcher, the
 * three-part Settings dialog, and the recovery paths (a rejected key opens
 * Settings, a failed switch offers Retry). A key typed into the renderer
 * goes to Main once and is never shown again.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CAP } from "@axe-os/client-core";
import { DEFAULT_NOTIFICATIONS, DEFAULT_RC } from "../shared/profiles";
import { PLAIN_HTTP_WARNING } from "./components/profile-setup";
import { shortcutKeycap } from "../shared/shortcuts";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";
import { goTo, inspect, openNode, openSettings, rail } from "../test/settings";

const KEY = "axe_live_SECRET_typed_in_renderer";

const keyNowhere = (api: MockApi) => {
  for (const k of api.keysSent) {
    expect(document.body.innerHTML).not.toContain(k);
    for (const i of document.querySelectorAll("input")) expect(i.value).not.toBe(k);
  }
};

/** The New Profile dialog, on Remote Server. */
async function newRemote(api: MockApi) {
  const { user } = mountApp(api);
  await user.click(await screen.findByRole("button", { name: /^Profile: / }));
  await user.click(await screen.findByRole("menuitem", { name: "+ New Profile" }));
  await user.click(await screen.findByRole("radio", { name: /Remote Server/ }));
  return user;
}

describe("New Profile", () => {
  it("notes an existing local server, and tells an Axe Cloud user where to connect from", async () => {
    const api = new MockApi();
    api.localRunning = true;
    const user = await newRemote(api);
    const line = "Using Axe Cloud? Open your instance and click Connect Axe Desktop.";
    expect(screen.getByTestId("profile-setup").textContent).toContain(line);
    await eventually(() => expect(screen.getByText("Existing local server detected — attach without restarting")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Open Axe Cloud" }));
    expect(api.calls.find((c) => c.method === "openExternal")?.args).toEqual(["https://cloud.axe-os.io"]);
    // It only opens the browser: nothing is saved.
    expect(api.calls.map((c) => c.method)).not.toContain("createProfile");
  });

  it("tests a remote server before saving, and never shows the key again", async () => {
    const api = new MockApi();
    const user = await newRemote(api);
    expect(screen.getByText("Stored in macOS Keychain · main process only")).toBeTruthy();
    // No CLI in the copy: where to get a key, in the Portal.
    expect((screen.getByLabelText("API Key") as HTMLInputElement).placeholder).toBe("Paste your API key");
    expect(screen.getByText("Create one in Portal → Access")).toBeTruthy();
    await user.type(screen.getByLabelText("Server URL"), "https://axe.example.com");
    await user.type(screen.getByLabelText("API Key"), KEY);
    expect((screen.getByLabelText("API Key") as HTMLInputElement).type).toBe("password");

    // The collapsed toggle: off by default, a node key field once on.
    const toggle = screen.getByRole("checkbox", { name: "Also run a local node on this Mac" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.queryByLabelText("Node key (optional)")).toBeNull();
    await user.click(toggle);
    expect(screen.getByLabelText("Node key (optional)")).toBeTruthy();

    // Each failure says what is wrong and saves nothing.
    for (const [status, text] of [
      ["unauthorized", "The server rejected this API key"],
      ["offline", "Can't reach axe.example.com"],
      ["server_too_old", "Server axe.example.com runs older protocol 1"],
      ["client_too_old", "Server axe.example.com requires protocol ≥ 3"],
    ] as const) {
      api.probe = { status, host: "axe.example.com", serverVersion: "", serverProtocol: 0, capabilities: [], missing: [], detail: status === "offline" ? "Can't reach axe.example.com" : status === "server_too_old" ? "Server axe.example.com runs older protocol 1 (0.10.0)" : status === "client_too_old" ? "Server axe.example.com requires protocol ≥ 3 (Desktop speaks 2)" : undefined };
      await user.click(screen.getByRole("button", { name: "Connect" }));
      await eventually(() => expect(screen.getByRole("alert").textContent).toContain(text));
      if (status === "client_too_old") expect(within(screen.getByRole("alert")).getByRole("button", { name: "Check for App Updates" })).toBeTruthy();
    }
    expect(api.calls.filter((c) => c.method === "createProfile")).toEqual([]);

    // A compatible server lacking a capability connects quietly.
    api.probe = { status: "connected", host: "axe.example.com", serverVersion: "0.12.0", serverProtocol: 2, capabilities: [CAP.chatWs], missing: [CAP.threads] };
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await eventually(() => expect(screen.queryByRole("dialog", { name: "New Profile" })).toBeNull());
    expect(api.calls.find((c) => c.method === "createProfile")?.args).toEqual(["remote", true, true]);
    expect(api.keysSent).toContain(KEY);
    keyNowhere(api);
  });

  it("warns, without blocking Connect, on plain http to a host outside a LAN", async () => {
    const api = new MockApi();
    const user = await newRemote(api);
    const warning = () => screen.queryByText(PLAIN_HTTP_WARNING);
    // https, and plain http on a LAN, say nothing.
    await user.type(screen.getByLabelText("Server URL"), "https://axe.example.com");
    expect(warning()).toBeNull();
    await user.clear(screen.getByLabelText("Server URL"));
    await user.type(screen.getByLabelText("Server URL"), "http://192.168.1.20:8790");
    expect(warning()).toBeNull();
    // A domain over plain http (wildcard DNS for a private address): a note.
    await user.clear(screen.getByLabelText("Server URL"));
    await user.type(screen.getByLabelText("Server URL"), "http://10-0-0-5.nip.io:8790");
    expect(warning()).toBeTruthy();
    await user.type(screen.getByLabelText("API Key"), KEY);
    api.probe = { status: "connected", host: "10-0-0-5.nip.io:8790", serverVersion: "0.15.0", serverProtocol: 2, capabilities: [], missing: [] };
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    expect(api.calls.find((c) => c.method === "createProfile")).toBeTruthy();
  });

  it("says when keys cannot be stored securely", async () => {
    const api = new MockApi();
    api.setProfiles({ keyStore: "unavailable" });
    await newRemote(api);
    expect(screen.getByText("No secure key storage on this system: keys cannot be saved")).toBeTruthy();
    expect((screen.getByLabelText("API Key") as HTMLInputElement).disabled).toBe(true);
  });
});

function twoProfiles() {
  const api = new MockApi();
  api.setProfiles({
    profiles: [
      ...api.profiles.profiles,
      { id: "hlab", name: "Home Lab", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} },
    ],
  });
  return api;
}

describe("Profile Switcher", () => {
  it("lists saved profiles, marks the active one and switches", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Profile: This Mac" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem").map((i) => i.textContent);
    expect(items).toEqual(["This MacActive", "Home LabIdle", "+ New Profile", `Settings${shortcutKeycap("settings")}`]);
    await settle();
    const epochBefore = api.hub.currentEpoch;
    expect(api.hub.getBots().length).toBeGreaterThan(0);
    await user.click(within(menu).getByRole("menuitem", { name: /Home Lab/ }));
    await eventually(() => expect(screen.getByRole("button", { name: "Profile: Home Lab" })).toBeTruthy());
    expect(api.calls.filter((c) => c.method === "switchProfile").map((c) => c.args)).toEqual([["hlab"]]);
    // The old server's data is gone: Main hub bumped epoch and reloads afresh for the new one.
    expect(api.hub.currentEpoch).toBeGreaterThan(epochBefore);
    await eventually(() => expect(api.calls.filter((c) => c.method === "listChats").length).toBeGreaterThan(1));
  });

  it("opens New Profile over the HUD", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await user.click(screen.getByRole("button", { name: "Profile: This Mac" }));
    await user.click(await screen.findByRole("menuitem", { name: "+ New Profile" }));
    const dialog = await screen.findByRole("dialog", { name: "New Profile" });
    await user.click(within(dialog).getByRole("button", { name: "Start Local" }));
    await eventually(() => expect(screen.queryByRole("dialog", { name: "New Profile" })).toBeNull());
    expect(api.profiles.profiles).toHaveLength(3);
    expect(api.profiles.activation.activeId).toBe(api.profiles.profiles[2]!.id);
  });
});


describe("Settings", () => {
  it("edits a remote profile's connection without showing its key", async () => {
    const api = twoProfiles();
    await act(async () => void (await api.switchProfile("hlab")));
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    expect(within(dialog).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Profile", "Server", "Telegram owner", "Danger zone"]);
    const key = within(dialog).getByLabelText("API Key") as HTMLInputElement;
    expect(key.value).toBe("");
    expect(key.placeholder).toBe("A key is stored; type a new one to replace it");
    // Nothing edited: no Save bar.
    expect(within(dialog).queryByRole("button", { name: /^Save/ })).toBeNull();

    api.probe = { status: "connected", host: "axe.example.com", serverVersion: "0.12.0", serverProtocol: 2, capabilities: [CAP.chatWs], missing: [CAP.threads] };
    await user.click(within(dialog).getByRole("button", { name: "Test Connection" }));
    // A toast, not text left in the card; the version without doubled parentheses.
    await eventually(() => expect(screen.getAllByText("Connected to axe.example.com · 0.12.0").length).toBeGreaterThan(0));
    expect(screen.getAllByText("Not on this server: chat_threads").length).toBeGreaterThan(0);
    expect(within(dialog).queryByText(/Connected to/)).toBeNull();
    // A failure is a toast as well.
    api.probe = { status: "unauthorized", host: "axe.example.com", serverVersion: "", serverProtocol: 2, capabilities: [], missing: [] };
    await user.click(within(dialog).getByRole("button", { name: "Test Connection" }));
    await eventually(() => expect(screen.getAllByText("The server rejected this API key").length).toBeGreaterThan(0));
    expect(within(dialog).queryByText("The server rejected this API key")).toBeNull();
    expect(api.calls.find((c) => c.method === "testConnection")?.args).toEqual([undefined, "hlab"]);

    // The edit stays while another section is open; the node is turned on by itself.
    await user.type(key, KEY);
    await openNode(user, dialog);
    await user.click(within(dialog).getByRole("switch", { name: "Also run a local node on this Mac" }));
    await eventually(() => expect(api.calls.filter((c) => c.method === "updateProfile").map((c) => c.args)).toEqual([["hlab", ["nodeEnabled"]]]));
    await goTo(user, dialog, "Connection");
    await user.click(within(dialog).getByRole("button", { name: "Save & Reconnect" }));
    await eventually(() => expect(within(dialog).getByText("Saved. Reconnecting…")).toBeTruthy());
    expect(api.calls.filter((c) => c.method === "updateProfile").at(-1)?.args).toEqual(["hlab", ["apiKey"]]);
    expect((within(dialog).getByLabelText("API Key") as HTMLInputElement).value).toBe("");
    keyNowhere(api);
  });

  it("notes plain http to a host outside a LAN while editing a remote profile's URL", async () => {
    const api = twoProfiles();
    await act(async () => void (await api.switchProfile("hlab")));
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    const url = within(dialog).getByLabelText("Server URL") as HTMLInputElement;
    const warning = () => within(dialog).queryByText(PLAIN_HTTP_WARNING);
    expect(url.value).toBe("https://axe.example.com");
    expect(warning()).toBeNull();
    await user.clear(url);
    await user.type(url, "http://10-0-0-5.nip.io:8790");
    expect(warning()).toBeTruthy();
    // Back to a LAN address, or to https: the note clears.
    await user.clear(url);
    await user.type(url, "http://192.168.1.20:8790");
    expect(warning()).toBeNull();
    await user.clear(url);
    await user.type(url, "https://axe.example.com");
    expect(warning()).toBeNull();
  });

  it("shows a local profile's directories and status, and applies app settings at once", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    expect(within(dialog).getByText("/profiles/this-mac/server")).toBeTruthy();
    expect(within(dialog).getByText("Running (started outside Desktop, which never stops it)")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Reveal" }));
    expect(api.calls.find((c) => c.method === "revealDir")?.args).toEqual(["this-mac", "server"]);
    await openNode(user, dialog);
    expect(within(dialog).getByText("Not managed by Desktop")).toBeTruthy();
    // The local profile's node uses the same switch as a remote one's.
    expect((within(dialog).getByRole("switch", { name: "Run a local node on this Mac" }) as HTMLInputElement).checked).toBe(true);
    await goTo(user, dialog, "General");
    await user.click(within(dialog).getByRole("radio", { name: "Light" }));
    await eventually(() => expect(document.documentElement.dataset.theme).toBe("light"));
    expect(api.profiles.app).toEqual({ webLinks: "axe", theme: "light", appIcon: "light", notifications: DEFAULT_NOTIFICATIONS, sttModel: null, rc: DEFAULT_RC });
    // Esc closes the dialog, not the HUD under it.
    const mode = screen.getByTestId("hud").dataset.mode;
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(screen.getByTestId("hud").dataset.mode).toBe(mode);
    await act(async () => void (await api.setAppSettings({ theme: "dark" })));
    await eventually(() => expect(document.documentElement.dataset.theme).toBeUndefined());
  });

  it("deletes a profile after confirming", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const dialog = await openSettings(user);
    await inspect(user, dialog, "hlab");
    await user.click(within(dialog).getByRole("button", { name: "Delete Profile…" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete Home Lab?" });
    await user.click(within(confirm).getByRole("button", { name: "Delete Profile" }));
    await eventually(() => expect(api.profiles.profiles.map((p) => p.id)).toEqual(["this-mac"]));
    // Back on the remaining profile.
    await eventually(() => expect(within(rail(dialog)).getByTestId("settings-profile").textContent).toBe("This MacLocal · Active"));
  });
});

function mockLightScheme(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  const orig = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      matches: query === "(prefers-color-scheme: light)" ? matches : false,
      media: query,
      onchange: null,
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
  return {
    set(next: boolean) {
      matches = next;
      for (const fn of listeners) fn();
    },
    restore() {
      window.matchMedia = orig;
    },
  };
}

describe("Title-bar theme toggle", () => {
  it("switches light/dark directly on click and keyboard without opening Settings, and picks the opposite when System", async () => {
    const scheme = mockLightScheme(false);
    try {
      const api = new MockApi();
      const { user } = mountApp(api);
      await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

      // Starts on System + dark OS: resolved dark, button offers light theme.
      const btn = screen.getByTestId("chrome-theme") as HTMLButtonElement;
      expect(btn.getAttribute("aria-label")).toBe("Switch to light theme");
      expect(btn.getAttribute("title")).toBe("Switch to light theme");
      await eventually(() => expect(document.documentElement.dataset.theme).toBeUndefined());

      // Click toggles System (resolved dark) -> explicit light, never opens Settings.
      await user.click(btn);
      await eventually(() => expect(document.documentElement.dataset.theme).toBe("light"));
      expect(api.profiles.app.theme).toBe("light");
      expect(btn.getAttribute("aria-label")).toBe("Switch to dark theme");
      expect(btn.getAttribute("title")).toBe("Switch to dark theme");
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

      // Click toggles explicit light -> explicit dark.
      await user.click(btn);
      await eventually(() => expect(document.documentElement.dataset.theme).toBeUndefined());
      expect(api.profiles.app.theme).toBe("dark");
      expect(btn.getAttribute("aria-label")).toBe("Switch to light theme");
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

      // Keyboard activation (Enter and Space) toggles theme without opening Settings.
      btn.focus();
      await user.keyboard("{Enter}");
      await eventually(() => expect(api.profiles.app.theme).toBe("light"));
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

      await user.keyboard(" ");
      await eventually(() => expect(api.profiles.app.theme).toBe("dark"));
      expect(document.documentElement.dataset.theme).toBeUndefined();
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();

      // Settings remains reachable via Profile menu and still offers System.
      const dialog = await openSettings(user, "General");
      await user.click(within(dialog).getByRole("radio", { name: "System" }));
      await eventually(() => expect(api.profiles.app.theme).toBe("system"));
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

      // OS switches to light while preference is System: resolved appearance and toggle target update.
      act(() => scheme.set(true));
      await eventually(() => expect(document.documentElement.dataset.theme).toBe("light"));
      expect(btn.getAttribute("aria-label")).toBe("Switch to dark theme");

      // Click toggles System (resolved light) -> explicit dark.
      await user.click(btn);
      await eventually(() => expect(api.profiles.app.theme).toBe("dark"));
      expect(document.documentElement.dataset.theme).toBeUndefined();
      expect(btn.getAttribute("aria-label")).toBe("Switch to light theme");
    } finally {
      scheme.restore();
    }
  });
});

describe("Recovery", () => {
  it("a rejected key opens Settings; a failed switch offers Retry; no active profile offers the saved ones", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    act(() => api.setConn({ status: "unauthorized", detail: "The server rejected this API key" }));
    await user.click(await screen.findByRole("button", { name: "Update API Key" }));
    await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    // No key stored (an imported profile): sign in, not "rejected".
    act(() => api.setConn({ status: "unauthorized", keyless: true, detail: "No API key is stored for this profile on this Mac." }));
    await screen.findByText(/^Sign in to /);
    expect(screen.queryByText("The server rejected this API key")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Add API Key" }));
    await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());

    act(() => api.setProfiles({ activation: { activeId: "this-mac", phase: "failed", server: "failed", node: "off", error: "Server: the daemon exited at once" } }));
    const banner = await screen.findByTestId("activation");
    expect(banner.textContent).toContain("Server: the daemon exited at once");
    await user.click(within(banner).getByRole("button", { name: "Retry" }));
    expect(api.calls.filter((c) => c.method === "switchProfile").map((c) => c.args)).toEqual([["this-mac"]]);

    act(() => api.setProfiles({ activation: { activeId: null, phase: "idle", server: "off", node: "off" } }));
    await eventually(() => expect(screen.queryByTestId("hud")).toBeNull());
    await user.click(within(await screen.findByTestId("activation")).getByRole("button", { name: "Home Lab" }));
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
  });

  it("a core update waits for the local node's runs, or restarts now", async () => {
    const api = twoProfiles();
    const { user } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    act(() => api.setProfiles({ activation: { activeId: "this-mac", phase: "ready", server: "running", node: "running", runs: 2, core: { runs: 2 } } }));
    const banner = await screen.findByTestId("core-update");
    expect(banner.textContent).toContain("Core update ready — will restart when 2 active runs finish");
    act(() => api.setProfiles({ activation: { activeId: "this-mac", phase: "ready", server: "running", node: "running", runs: 1, core: { runs: 1 } } }));
    await eventually(() => expect(screen.getByTestId("core-update").textContent).toContain("when 1 active run finishes"));
    await user.click(within(screen.getByTestId("core-update")).getByRole("button", { name: "Restart now" }));
    expect(api.calls.filter((c) => c.method === "restartDaemons")).toHaveLength(1);
    await eventually(() => expect(screen.queryByTestId("core-update")).toBeNull());
  });

  it("drops an open quote reply and thread focus when switching profiles", async () => {
    const api = twoProfiles();
    const { user, hud } = mountApp(api);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    let msg!: HTMLElement;
    await eventually(() => {
      const el = [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] article')].find((a) => a.textContent?.includes("Hello, I am"));
      expect(el).toBeTruthy();
      msg = el!;
    });
    act(() => {
      hud.getState().toggleFull();
      hud.getState().draftThread(Number(msg.dataset.messageId));
      hud.getState().setThreadFocus(true);
    });
    await user.click(within(msg).getByRole("button", { name: "Reply" }));
    await screen.findByTestId("reply-chip");
    expect(hud.getState().reply).not.toBeNull();
    expect(hud.getState().threadFocus).toBe(true);

    // Switch to the second profile (both profiles share chat ID 1).
    await act(async () => void api.switchProfile("hlab"));
    await eventually(() => expect(hud.getState().chatId).toBe(1));
    await eventually(() => expect(hud.getState().reply).toBeNull());
    expect(screen.queryByTestId("reply-chip")).toBeNull();
    expect(hud.getState().threadFocus).toBe(false);
  });
});
