/** The message box: it grows with the text, and the draft is saved as it is typed. Above the text, that it starts a new thread, and the message a reply is to. */
import { parseLeadingSlashCommand, replyingTo, THREAD_COMMAND, THREAD_PLACEHOLDER } from "@axe-os/client-core";
import type { ChatMessage } from "@axe-os/api-types";
import { actionIcons, controlHeight, headerIcons } from "@axe-os/tokens";
import { useEffect, useRef, useState, type ComponentRef } from "react";
import { AppState, Platform, Pressable, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { useDraft, useReply, useThreadMode } from "../hooks";
import { session } from "../session";
import { useTheme } from "../theme";
import type { Box as At } from "../writing";
import { Glyph, sendIcon, useScale } from "./glyphs";
import { T } from "./text";

const LINE = 22;
const SEND = 36;
/** From this text size on, the buttons stand under the text: beside it they would leave room for a few letters only. */
const UNDER = 1.6;
/** What stands above the text grows this far, to leave the text its room. */
const CHIP = 1.6;

type Chip = { id: string; title: string; text?: string; close: string; onClose: () => void };
/** The button at the left; pressed on, it opens the keyboard. */
type Lead = { on: boolean; onPress: () => void };
type BoxProps = { label: string; placeholder?: string; button: string; text: string; onText: (t: string) => void; busy: boolean; onSend: () => void; chips?: Chip[]; lead?: Lead; /** The keyboard opens when this changes to something. */ focus?: number; /** The keyboard opens with the box. */ open?: boolean };

function Box({ label, placeholder = label, button, text, onText, busy, onSend, chips = [], lead, focus, open = false }: BoxProps) {
  const theme = useTheme();
  const scale = useScale(3);
  const size = SEND * useScale(1.4);
  const { fontScale } = useWindowDimensions();
  const under = !!lead && fontScale >= UNDER;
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
  const field = (
    <TextInput
      ref={input}
      accessibilityLabel={label}
      placeholder={placeholder}
      placeholderTextColor={theme.textTertiary}
      selectionColor={theme.accentBlue}
      multiline
      value={text}
      onChangeText={onText}
      style={[s.input, under ? { flexShrink: 1, minHeight: LINE * scale + 22 } : s.fill, { color: theme.textPrimary, maxHeight: 6 * LINE * scale + 22 }]}
    />
  );
  return (
    <View style={[s.box, { backgroundColor: theme.surface1, borderColor: theme.borderColor }]}>
      {chips.map((chip) => (
        <View key={chip.id} style={s.chip} testID={chip.id}>
          <View style={s.fill} accessible accessibilityLabel={chip.text === undefined ? chip.title : `${chip.title}: ${chip.text}`} accessibilityLiveRegion="polite">
            <T size="small" weight="600" color="textSecondary" numberOfLines={1} maxFontSizeMultiplier={CHIP}>
              {chip.title}
            </T>
            {chip.text !== undefined && (
              <T size="small" color="textTertiary" numberOfLines={1} maxFontSizeMultiplier={CHIP}>
                {chip.text}
              </T>
            )}
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={chip.close} accessibilityState={{ disabled: busy }} disabled={busy} onPress={chip.onClose} style={({ pressed }) => [s.close, pressed && s.pressed]}>
            <Glyph icon={headerIcons.close} size={16} />
          </Pressable>
        </View>
      ))}
      {under && field}
      <View testID="box-buttons" style={[s.line, under && s.apart]}>
        {lead && (
          <Pressable
            testID="thread-button"
            accessibilityRole="button"
            accessibilityLabel="New thread"
            accessibilityState={{ selected: lead.on, disabled: busy }}
            disabled={busy}
            onPress={() => {
              if (!lead.on) input.current?.focus();
              lead.onPress();
            }}
            style={({ pressed }) => [s.lead, { width: size + 12, height: size + 12 }, pressed && s.pressed]}
          >
            {/* A view of its own from the start: Android draws one that comes with its colour without round corners. */}
            <View collapsable={false} style={[s.round, { width: size, height: size, backgroundColor: lead.on ? theme.accentBlueBg : "transparent" }]}>
              <Glyph icon={actionIcons.thread} size={20} color={lead.on ? "accentBlue" : "textTertiary"} />
            </View>
          </Pressable>
        )}
        {!under && field}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={button}
          accessibilityState={{ disabled: !ready, busy }}
          disabled={!ready}
          hitSlop={8}
          onPress={onSend}
          style={({ pressed }) => [s.round, s.send, { width: size, height: size, backgroundColor: ready ? theme.actionBg : theme.surface3 }, pressed && s.pressed]}
        >
          <Glyph icon={sendIcon} size={18} color={ready ? "actionFg" : "textTertiary"} />
        </Pressable>
      </View>
    </View>
  );
}

type ComposerProps = {
  chat: At;
  me: string;
  label: string;
  sending: boolean;
  /** With the keyboard, from the start. */
  open?: boolean;
  /** A thread can start here. */
  threads?: boolean;
  onSend: () => void;
};

export function Composer({ chat, me, label, sending, open = false, threads = false, onSend }: ComposerProps) {
  const text = useDraft(chat);
  const reply = useReply(chat);
  const thread = useThreadMode(chat) && threads;
  const setThread = (on: boolean) => session.writing.setThread(chat, on);
  const type = (t: string) => {
    const typed = threads ? parseLeadingSlashCommand(t) : null;
    const starts = typed?.name === THREAD_COMMAND && typed.hasSeparator;
    session.writing.setDraft(chat, starts ? typed.args : t);
    if (starts) setThread(true);
  };
  // As Desktop: the command alone waits for a message.
  const send = () => {
    const typed = threads ? parseLeadingSlashCommand(text) : null;
    if (typed?.name !== THREAD_COMMAND) return onSend();
    session.writing.setDraft(chat, typed.args);
    setThread(true);
    if (typed.args.trim()) onSend();
  };
  const chips: Chip[] = [];
  if (thread) chips.push({ id: "thread-chip", title: "New thread", close: "Cancel new thread", onClose: () => setThread(false) });
  if (reply) chips.push({ id: "chip", title: `Replying to ${replyingTo(reply.sender, me)}`, text: reply.text, close: "Cancel reply", onClose: () => session.writing.setReply(chat, null) });
  return (
    <Box
      label={thread ? `${label}, in a new thread` : label}
      placeholder={thread ? THREAD_PLACEHOLDER : label}
      button="Send"
      text={text}
      onText={type}
      busy={sending}
      onSend={send}
      focus={reply?.id}
      open={open}
      chips={chips}
      lead={threads ? { on: thread, onPress: () => setThread(!thread) } : undefined}
    />
  );
}

/** The box while a sent message is changed; the draft waits under it. */
export function Editor({ m, busy, onSave, onClose }: { m: ChatMessage; busy: boolean; onSave: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState(m.text);
  return <Box label="Edit message" button="Save" text={text} onText={setText} busy={busy} onSend={() => onSave(text)} open chips={[{ id: "chip", title: "Edit message", text: m.text.replace(/\s+/g, " "), close: "Cancel", onClose }]} />;
}

const s = StyleSheet.create({
  // Where the keyboard leaves too little room the text gives way, and scrolls.
  box: { flexShrink: 1, marginHorizontal: 12, marginBottom: 8, minHeight: 50, borderRadius: 26, borderWidth: StyleSheet.hairlineWidth, paddingLeft: 20, paddingRight: 7 },
  line: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", paddingTop: 6 },
  fill: { flex: 1 },
  close: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center", marginRight: -4 },
  input: { fontSize: 17, lineHeight: LINE, paddingTop: 13, paddingBottom: 13, textAlignVertical: "center" },
  round: { borderRadius: 2 * SEND, alignItems: "center", justifyContent: "center" },
  send: { marginBottom: 6 },
  // Its left edge is the box's, so that the text starts close to it.
  lead: { marginLeft: -20, marginRight: -6, alignItems: "center", justifyContent: "center" },
  apart: { justifyContent: "space-between" },
  pressed: { opacity: 0.6 },
});
