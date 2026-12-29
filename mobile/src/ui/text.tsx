import { Platform, Text, type TextProps } from "react-native";
import { useTheme, type Theme } from "../theme";

/** Point sizes at the phone's normal text size; the system scales them. */
const SIZES = { title: [34, 41], head: [20, 26], body: [17, 24], row: [17, 22], sub: [14, 19], small: [13, 18] } as const;

export const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

export type TProps = TextProps & { size?: keyof typeof SIZES; color?: keyof Theme; weight?: "400" | "500" | "600" | "700" };

export function T({ size = "body", color = "textPrimary", weight = "400", style, ...rest }: TProps) {
  const theme = useTheme();
  const [fontSize, lineHeight] = SIZES[size];
  return <Text {...rest} style={[{ fontSize, lineHeight, color: theme[color], fontWeight: weight }, style]} />;
}
