// @vitest-environment jsdom
/**
 * The ways into Settings besides the profile menu's row: the application
 * menu's Settings… (`⌘,`, a push from Main without a section) and ⌘K, where
 * "Settings" and each of its sections are found by name.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { shortcutKeycap } from "../shared/shortcuts";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";
import { goTo, openSettings, rail } from "../test/settings";
import { cmdkSettingsItems } from "./components/cmdk";
import { SETTINGS_SECTIONS } from "./components/settings-dialog";
import { pickUiState } from "./ui-state";
import { createHud } from "./hud-store";

const labels = (q: string) => cmdkSettingsItems(q).map((i) => i.label);
const shownSection = (dialog: HTMLElement) => rail(dialog).querySelector('[aria-current]')?.textContent;

async function mounted(api = new MockApi()) {
  const app = mountApp(api);
  await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
  return { api, ...app };
}

describe("⌘K Settings rows", () => {
  it("finds every section of the dialog by its title, alone and after “settings”", () => {
    for (const [section, title] of SETTINGS_SECTIONS) {
      for (const q of [title, title.toLowerCase(), `settings ${title}`]) {
        expect(cmdkSettingsItems(q).find((i) => i.section === section)?.label, q).toBe(title);
      }
    }
  });

  it("matches words from 4 letters on, and stays out of other searches", () => {
    expect(labels("settings")).toEqual(["Settings"]);
    expect(labels("preferences")).toEqual(["Settings"]);
    expect(labels("sett")).toEqual(["Settings"]);
    expect(labels("notif")).toEqual(["Notification Rules", "Notifications"]);
    expect(labels("remote con")).toEqual([]);
    expect(labels("remote cont")).toEqual(["Remote Control"]);
    expect(labels("cli")).toEqual(["CLI"]);
    for (const q of ["", "  ", "to", "co", "cos", "s", "voice memo", "client", "#412"]) expect(labels(q), q).toEqual([]);
  });

  it("opens the section picked, closes ⌘K, and lists nothing before typing", async () => {
    const { user, hud } = await mounted();
    act(() => hud.getState().setCmdk(true));
    await settle();
    expect(document.querySelector('#cmdk-list [data-kind="settings"]')).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "notification rules" } });
    const row = await screen.findByRole("option", { name: /^Notification Rules/ });
    expect(row.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(shownSection(dialog)).toBe("Notification Rules");
    expect(screen.queryByTestId("cmdk")).toBeNull();
  });
});

describe("Settings… (⌘,)", () => {
  it("opens the section shown last, over ⌘K too", async () => {
    const { api, user, hud } = await mounted();
    const first = await openSettings(user, "Voice");
    await user.keyboard("{Escape}");
    await eventually(() => expect(first.isConnected).toBe(false));
    act(() => hud.getState().setCmdk(true));
    await act(async () => api.emitOpenSettings(null));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(shownSection(dialog)).toBe("Voice");
    expect(screen.queryByTestId("cmdk")).toBeNull();
  });

  it("waits for the saved section when the window has just opened", async () => {
    const api = new MockApi();
    api.uiStates.set(api.profiles.activation.activeId ?? "none", pickUiState(createHud().getState(), "remote"));
    mountApp(api);
    await act(async () => api.emitOpenSettings(null));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    expect(shownSection(dialog)).toBe("Remote Control");
  });

  it("leaves an open Settings, with its unsaved edits, as it is", async () => {
    const { api, user } = await mounted();
    const dialog = await openSettings(user, "Voice");
    await goTo(user, dialog, "Connection");
    const name = within(dialog).getByRole("textbox", { name: "Profile name" }) as HTMLInputElement;
    await user.type(name, " edited");
    const typed = name.value;
    await act(async () => api.emitOpenSettings(null));
    await settle();
    expect((screen.getByRole("textbox", { name: "Profile name" }) as HTMLInputElement).value).toBe(typed);
  });

  it("shows its key on the profile menu's row", async () => {
    const { user } = await mounted();
    await user.click(await screen.findByRole("button", { name: /^Profile: / }));
    const row = await screen.findByRole("menuitem", { name: "Settings" });
    expect(row.textContent).toBe(`Settings${shortcutKeycap("settings")}`);
  });
});
