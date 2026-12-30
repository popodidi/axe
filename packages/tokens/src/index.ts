import type { colors } from "./generated";

export * from "./generated";
export * from "./icons";
export * from "./widget-css";

export type Theme = keyof typeof colors;
export type ColorName = keyof (typeof colors)["dark"];
/** One theme's colors: what a screen takes, whichever theme is on. */
export type Colors = Readonly<Record<ColorName, string>>;
