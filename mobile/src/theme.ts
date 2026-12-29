import { colors, type Colors } from "@axe-os/tokens";
import { useColorScheme } from "react-native";

export type Theme = Colors;

export const useTheme = (): Theme => (useColorScheme() === "light" ? colors.light : colors.dark);

/** The side margin of every screen. */
export const GUTTER = 20;
