/** The two looks of the app icon, and the one each app is built with (electron-builder.yml, electron-builder.edge.yml). */
export type IconTone = "light" | "dark";
export const BUILT_ICON = { stable: "light", edge: "dark" } as const satisfies Record<string, IconTone>;
