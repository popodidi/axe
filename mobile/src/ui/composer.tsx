/** The message box: it grows with the text, and the draft is saved as it is typed. */
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { useDraft } from "../hooks";
import { session } from "../session";
import { useTheme } from "../theme";
import { Glyph, sendIcon, useScale } from "./glyphs";

const LINE = 22;
const SEND = 36;

export function Composer({ chat, label, sending, onSend }: { chat: number; label: string; sending: boolean; onSend: () => void }) {
  const theme = useTheme();
  const text = useDraft(chat);
  const scale = useScale(3);
  const size = SEND * useScale(1.4);
  const ready = !!text.trim() && !sending;
  return (
    <View style={[s.box, { backgroundColor: theme.surface1, borderColor: theme.borderColor }]}>
      <TextInput
        accessibilityLabel={label}
        placeholder={label}
        placeholderTextColor={theme.textTertiary}
        selectionColor={theme.accentBlue}
        multiline
        value={text}
        onChangeText={(t) => session.writing.setDraft(chat, t)}
        style={[s.input, { color: theme.textPrimary, maxHeight: 6 * LINE * scale + 22 }]}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Send"
        accessibilityState={{ disabled: !ready, busy: sending }}
        disabled={!ready}
        hitSlop={8}
        onPress={onSend}
        style={({ pressed }) => [s.send, { width: size, height: size, backgroundColor: ready ? theme.actionBg : theme.surface3 }, pressed && s.pressed]}
      >
        <Glyph icon={sendIcon} size={18} color={ready ? "actionFg" : "textTertiary"} />
      </Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  box: { flexDirection: "row", alignItems: "flex-end", gap: 8, marginHorizontal: 12, marginBottom: 8, minHeight: 50, borderRadius: 26, borderWidth: StyleSheet.hairlineWidth, paddingLeft: 20, paddingRight: 7 },
  input: { flex: 1, fontSize: 17, lineHeight: LINE, paddingTop: 13, paddingBottom: 13, textAlignVertical: "center" },
  send: { borderRadius: 2 * SEND, marginBottom: 6, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
