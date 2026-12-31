/** A line of text to fill in, with its name above it. */
import { radius } from "@axe-os/tokens";
import type { ComponentRef, ReactNode, Ref } from "react";
import { StyleSheet, TextInput, View, type TextInputProps } from "react-native";
import { useTheme } from "../theme";
import { T } from "./text";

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
