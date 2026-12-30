/**
 * Settings in the rendered renderer: open it from the profile pill and,
 * optionally, move to a rail section (Connection, Bots,
 * Nodes, Runtimes, Routing, Notification Rules, General, Voice, Notifications, CLI,
 * Updates).
 */
import { screen, waitFor, within } from "@testing-library/react";
import type { mountApp } from "./render";

export type SectionName = "Connection" | "Bots" | "Nodes" | "Runtimes" | "Routing" | "Notification Rules" | "General" | "Remote Control" | "Voice" | "Notifications" | "Privacy" | "CLI" | "Updates";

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

/** Settings → Nodes → a node's page; without a name, this Mac's. */
export async function openNode(user: ReturnType<typeof mountApp>["user"], dialog: HTMLElement, node?: string) {
  await goTo(user, dialog, "Nodes");
  const line = await waitFor(() => {
    const found = dialog.querySelector<HTMLElement>(node === undefined ? '[data-testid="nodes"] li' : `li[data-node="${node}"]`);
    if (!found) throw new Error(`no node ${node ?? "of this Mac"} listed`);
    return found;
  });
  await user.click(line.querySelector<HTMLElement>("[data-control=node-open]")!);
}

/** Inspect another profile (by id: names may repeat) from the rail's profile picker. */
export async function inspect(user: ReturnType<typeof mountApp>["user"], dialog: HTMLElement, id: string) {
  await user.click(within(rail(dialog)).getByRole("combobox", { name: "Profile" }));
  const options = await screen.findAllByRole("option");
  await user.click(options.find((o) => o.dataset.value === id)!);
}
