/**
 * Settings in the rendered renderer: open it from the profile pill and,
 * optionally, move to a rail section (Connection, Local Node,
 * Speech-to-Text, Notification Rules, General, Voice, Notifications, CLI,
 * Updates).
 */
import { screen, within } from "@testing-library/react";
import type { mountApp } from "./render";

export type SectionName = "Connection" | "Local Node" | "Speech-to-Text" | "Notification Rules" | "General" | "Remote Control" | "Voice" | "Notifications" | "Privacy" | "CLI" | "Updates";

export const rail = (dialog: HTMLElement) => within(dialog).getByRole("navigation", { name: "Settings sections" });

export async function goTo(user: ReturnType<typeof mountApp>["user"], dialog: HTMLElement, section: SectionName) {
  await user.click(within(rail(dialog)).getByRole("button", { name: section }));
}

export async function openSettings(user: ReturnType<typeof mountApp>["user"], section?: SectionName) {
  await user.click(await screen.findByRole("button", { name: /^Profile: / }));
  await user.click(await screen.findByRole("menuitem", { name: "Settings" }));
  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  if (section) await goTo(user, dialog, section);
  return dialog;
}

/** Inspect another profile (by id: names may repeat) from the rail's profile picker. */
export async function inspect(user: ReturnType<typeof mountApp>["user"], dialog: HTMLElement, id: string) {
  await user.click(within(rail(dialog)).getByRole("combobox", { name: "Profile" }));
  const options = await screen.findAllByRole("option");
  await user.click(options.find((o) => o.dataset.value === id)!);
}
