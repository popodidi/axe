/** "Pin to phone" and "Unpin from phone" for what a pane shows: the server keeps one list for all phones and tablets. */
import { isPinned, pinSizes } from "@axe-os/client-core";
import { useToast } from "@axe-os/ui";
import type { PaneInstance } from "../../shared/canvas/contract";
import { useAxe } from "../api";
import { useHubView } from "../hub-client";
import type { ItemActions } from "../link-menu";

const PINS = { kind: "pins.list" } as const;

/** What a pane shows as an item of the list, or null when it cannot be pinned. */
function itemOf({ widgetId, bindings }: PaneInstance): string | null {
  const item = widgetId === "axe.doc" ? `doc:${String(bindings.path)}` : `widget:${widgetId}`;
  return pinSizes(item).length > 0 ? item : null;
}

/** The menu items of a pane; none on a server without the list, or for a pane that cannot be pinned. */
export function usePhonePin(pane: PaneInstance, title: string): Pick<ItemActions, "pinPhone" | "unpinPhone"> {
  const api = useAxe();
  const toast = useToast();
  const item = itemOf(pane);
  const pins = useHubView(item ? PINS : null)?.pins;
  if (!item || !pins) return {};
  const change = async (pin: boolean) => {
    const res = await api.hubAction(pin ? { type: "addPin", item } : { type: "removePin", item });
    if (!res.ok) toast.error(pin ? "Could not pin to the phone" : "Could not unpin from the phone", res.error);
    else toast.success(pin ? `${title} is on the phone’s home screen` : `${title} is off the phone’s home screen`);
  };
  return isPinned(pins, item) ? { unpinPhone: () => void change(false) } : { pinPhone: () => void change(true) };
}
