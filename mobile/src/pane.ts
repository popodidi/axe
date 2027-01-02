import { createContext, useContext } from "react";
import { Dimensions, I18nManager, Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Column, Fold } from "./columns";

/** In a split view a choice changes this page's params. Elsewhere it opens a page. */
export type Choice = { id: string; parent?: string; root?: string; bot?: string; at?: string; jump?: string; inboxGroup?: string; inboxTitle?: string; inboxUpto?: string };
export const Choose = createContext<((params: Choice) => void) | undefined>(undefined);

export const SideSearch = createContext(false);
export const Division = createContext<Fold | undefined>(undefined);

// Pane and divider positions are physical window coordinates. React Native
// mirrors "left" in RTL, which would put the content under the status items.
export function useRTLStatusBar() {
  const fold = useContext(Division);
  return I18nManager.isRTL && !!fold?.statusEnd;
}

export const Pane = createContext<Column | undefined>(undefined);
export const EditorFocus = createContext<(focused: boolean) => void>(() => {});

/** Menus are in window coordinates, even when the row that opened one is in a pane. */
export function usePane(): Column {
  const pane = useContext(Pane);
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  return pane ?? { left: insets.left, width: width - insets.left - insets.right };
}

/** A floating iPad window puts its controls over the first button in the leftmost header. */
export function useWindowControls() {
  const { width } = useWindowDimensions();
  const pane = useContext(Pane);
  return Platform.OS === "ios" && Platform.isPad && !pane?.left && width < Dimensions.get("screen").width;
}
