/** A line of text to fill in, with its name above it. */
import { radius } from "@axe-os/tokens";
import type { ComponentRef, ReactNode, Ref } from "react";
import { Platform, StyleSheet, TextInput, View, type TextInputProps } from "react-native";
import { useTheme } from "../theme";
import { T } from "./text";

/**
 * The name of a box whose placeholder says the same. VoiceOver reads the
 * placeholder of an empty box too (React Native adds it to the label, UIKit gives
 * it as the value): there it is the name, or the same would be said twice.
 */
export const boxName = (label: string, text: string) => (Platform.OS === "ios" && !text ? undefined : label);

/** `problem`: what is wrong with what was typed, below it. */
export function Field({ label, trailing, inputRef, problem, style, ...input }: { label: string; trailing?: ReactNode; inputRef?: Ref<ComponentRef<typeof TextInput>>; problem?: string | null } & TextInputProps) {
  const theme = useTheme();
  return (
    <View style={s.field}>
      <T size="body" weight="500">
        {label}
      </T>
      <View style={[s.box, { backgroundColor: theme.surface2 }]}>
        <TextInput
          ref={inputRef}
          accessibilityLabel={label}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          placeholderTextColor={theme.textTertiary}
          selectionColor={theme.accentBlue}
          style={[s.input, { color: theme.textPrimary }, style]}
          {...input}
        />
        {trailing}
      </View>
      {!!problem && (
        <T size="sub" color="statusDanger" accessibilityRole="alert">
          {problem}
        </T>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  field: { gap: 8 },
  box: { flexDirection: "row", alignItems: "center", borderRadius: radius.lg, minHeight: 50 },
  input: { flex: 1, fontSize: 17, paddingHorizontal: 16, paddingVertical: 12, minHeight: 50 },
});
