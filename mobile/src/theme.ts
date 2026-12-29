/** The colours of packages/ui/src/styles/{brand,accent}-tokens.css, for native screens. */
import { useColorScheme } from "react-native";

const dark = {
  bg: "#090a0b",
  surface1: "#1b1b1b",
  surface2: "#242424",
  surface3: "#303030",
  text: "#f5f6f8",
  text2: "#b9bbc0",
  text3: "#a0a0a0",
  border: "#383838",
  actionBg: "#f5f6f8",
  actionFg: "#090a0b",
  blue: "#8bb8ff",
  blueBg: "#203149",
  teal: "#67d4ba",
  amber: "#edbf79",
  warning: "#e2bd7e",
  danger: "#eda5a0",
};

export type Theme = typeof dark;

const light: Theme = {
  bg: "#fafafa",
  surface1: "#ffffff",
  surface2: "#f4f4f4",
  surface3: "#e8e8e8",
  text: "#161719",
  text2: "#494c52",
  text3: "#666666",
  border: "#e5e5e5",
  actionBg: "#161719",
  actionFg: "#fafafa",
  blue: "#315fba",
  blueBg: "#e9f0fc",
  teal: "#147762",
  amber: "#95600c",
  warning: "#775616",
  danger: "#a23f38",
};

export const themes = { dark, light };

export const useTheme = (): Theme => (useColorScheme() === "light" ? light : dark);

/** The side margin of every screen. */
export const GUTTER = 20;
