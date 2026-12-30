/** The message box: it grows with the text, and the draft is saved as it is typed. Above it, the message a reply is to. */
import { replyingTo } from "@axe-os/client-core";
import type { ChatMessage } from "@axe-os/api-types";
import { controlHeight, headerIcons } from "@axe-os/tokens";
import { useEffect, useRef, useState, type ComponentRef } from "react";
import { AppState, Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useDraft, useReply } from "../hooks";
import { session } from "../session";
import { useTheme } from "../theme";
import type { Box as At } from "../writing";
import { Glyph, sendIcon, useScale } from "./glyphs";
import { T } from "./text";

const LINE = 22;
const SEND = 36;

type Chip = { title: string; text: string; close: string; onClose: () => void };
type BoxProps = { label: string; button: string; text: string; onText: (t: string) => void; busy: boolean; onSend: () => void; chip?: Chip; /** The keyboard opens when this changes to something. */ focus?: number; /** The keyboard opens with the box. */ open?: boolean };

function Box({ label, button, text, onText, busy, onSend, chip, focus, open = false }: BoxProps) {
  const theme = useTheme();
  const scale = useScale(3);
  const size = SEND * useScale(1.4);
  const ready = !!text.trim() && !busy;
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const focused = useRef(open ? undefined : focus);
  useEffect(() => {
    if (focused.current === focus && !open) return;
    focused.current = focus;
    if (focus === undefined && !open) return;
    const go = () => input.current?.focus();
    const timers = [setTimeout(go, 150)];
    // The menu this was picked in has a window of its own on Android: no keyboard opens until the app's has the focus back.
    const back = Platform.OS === "android" ? AppState.addEventListener("focus", go) : undefined;
    timers.push(setTimeout(() => back?.remove(), 1500));
    return () => {
      timers.forEach(clearTimeout);
      back?.remove();
    };
  }, [focus, open]);
  return (
    <View style={[s.box, { backgroundColor: theme.surface1, borderColor: theme.borderColor }]}>
      {chip && (
        <View style={s.chip} testID="chip">
          <View style={s.fill} accessible accessibilityLabel={`${chip.title}: ${chip.text}`} accessibilityLiveRegion="polite">
            <T size="small" weight="600" color="textSecondary" numberOfLines={1}>
              {chip.title}
            </T>
            <T size="small" color="textTertiary" numberOfLines={1}>
              {chip.text}
            </T>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={chip.close} onPress={chip.onClose} style={({ pressed }) => [s.close, pressed && s.pressed]}>
            <Glyph icon={headerIcons.close} size={16} />
          </Pressable>
        </View>
      )}
      <View style={s.line}>
        <TextInput
          ref={input}
          accessibilityLabel={label}
          placeholder={label}
          placeholderTextColor={theme.textTertiary}
          selectionColor={theme.accentBlue}
          multiline
          value={text}
          onChangeText={onText}
          style={[s.input, { color: theme.textPrimary, maxHeight: 6 * LINE * scale + 22 }]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={button}
          accessibilityState={{ disabled: !ready, busy }}
          disabled={!ready}
          hitSlop={8}
          onPress={onSend}
          style={({ pressed }) => [s.send, { width: size, height: size, backgroundColor: ready ? theme.actionBg : theme.surface3 }, pressed && s.pressed]}
        >
          <Glyph icon={sendIcon} size={18} color={ready ? "actionFg" : "textTertiary"} />
        </Pressable>
      </View>
    </View>
  );
}

export function Composer({ chat, me, label, sending, open = false, onSend }: { chat: At; me: string; label: string; sending: boolean; /** With the keyboard, from the start. */ open?: boolean; onSend: () => void }) {
  const text = useDraft(chat);
  const reply = useReply(chat);
  return (
    <Box
      label={label}
      button="Send"
      text={text}
      onText={(t) => session.writing.setDraft(chat, t)}
      busy={sending}
      onSend={onSend}
      focus={reply?.id}
      open={open}
      chip={reply && { title: `Replying to ${replyingTo(reply.sender, me)}`, text: reply.text, close: "Cancel reply", onClose: () => session.writing.setReply(chat, null) }}
    />
  );
}

/** The box while a sent message is changed; the draft waits under it. */
export function Editor({ m, busy, onSave, onClose }: { m: ChatMessage; busy: boolean; onSave: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState(m.text);
  return <Box label="Edit message" button="Save" text={text} onText={setText} busy={busy} onSend={() => onSave(text)} open chip={{ title: "Edit message", text: m.text.replace(/\s+/g, " "), close: "Cancel", onClose }} />;
}

const s = StyleSheet.create({
  box: { marginHorizontal: 12, marginBottom: 8, minHeight: 50, borderRadius: 26, borderWidth: StyleSheet.hairlineWidth, paddingLeft: 20, paddingRight: 7 },
  line: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", paddingTop: 6 },
  fill: { flex: 1 },
  close: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center", marginRight: -4 },
  input: { flex: 1, fontSize: 17, lineHeight: LINE, paddingTop: 13, paddingBottom: 13, textAlignVertical: "center" },
  send: { borderRadius: 2 * SEND, marginBottom: 6, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
