/** The message box: it grows with the text, and the draft is saved as it is typed. Above the text, that it starts a new thread, and the message a reply is to. */
import { parseLeadingSlashCommand, replyingTo, THREAD_COMMAND, THREAD_PLACEHOLDER, VOICE_STATE } from "@axe-os/client-core";
import type { ChatMessage } from "@axe-os/api-types";
import { actionIcons, controlHeight, headerIcons } from "@axe-os/tokens";
import { useFocusEffect } from "expo-router";
import { useContext, useCallback, useEffect, useRef, useState, type ComponentRef } from "react";
import { AppState, Platform, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { SendCommand } from "../../modules/send-command";
import type { Voice } from "../dictation";
import { useDictation, useDraft, useReply, useThreadMode } from "../hooks";
import { EditorFocus } from "../pane";
import { session } from "../session";
import { useTheme } from "../theme";
import type { Box as At } from "../writing";
import { canSendVoice, Microphone, VoiceLine, VoiceNote } from "./dictation";
import { Glyph, sendIcon, useScale } from "./glyphs";
import { boxName } from "./field";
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
/** The microphone, while it listens its state; `cursor`: where the words went, once. */
type Mic = { voice: Voice | null; onStart: (cursor: number | undefined) => void; cursor: () => number | undefined };
type BoxProps = { label: string; placeholder?: string; button: string; text: string; onText: (t: string) => void; busy: boolean; onSend: () => void; chips?: Chip[]; lead?: Lead; mic?: Mic; /** The keyboard opens when this changes to something. */ focus?: number; /** The keyboard opens with the box. */ open?: boolean };

function Box({ label, placeholder = label, button, text, onText, busy, onSend, chips = [], lead, mic, focus, open = false }: BoxProps) {
  const theme = useTheme();
  const scale = useScale(3);
  const size = SEND * useScale(1.4);
  const { fontScale } = useWindowDimensions();
  const voice = mic?.voice ?? null;
  const under = (!!lead || !!mic) && fontScale >= UNDER;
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
  // Where the cursor is, as far as the person put it there: text that came from elsewhere leaves it at the end.
  const cursor = useRef<{ text: string; at: number } | null>(null);
  const latest = useRef(text);
  latest.current = text;
  const change = (t: string) => {
    latest.current = t;
    if (cursor.current) cursor.current.text = t;
    onText(t);
  };
  // An iPhone keeps a text without the cursor where it was scrolled to: this brings the newest words into sight.
  const follow = (at: number) => Platform.OS === "ios" && input.current?.setSelection(at, at);
  const heard = voice?.words.end;
  useEffect(() => {
    if (heard !== undefined && !input.current?.isFocused()) follow(heard);
  }, [heard, text]);
  const spoken = useRef(false);
  useEffect(() => {
    if (voice) return void (spoken.current = true);
    if (!spoken.current) return;
    spoken.current = false;
    const at = mic?.cursor();
    if (at === undefined) return;
    cursor.current = { text, at };
    if (input.current?.isFocused()) input.current.setSelection(at, at);
    else follow(at);
  }, [voice, mic, text]);
  const words = voice && voice.words.end > voice.words.start ? voice.words : null;
  const hint = voice ? VOICE_STATE[voice.phase] : placeholder;
  const editing = useContext(EditorFocus);
  const field = (
    <TextInput
      key="field"
      onFocus={() => editing(true)}
      onBlur={() => editing(false)}
      ref={input}
      accessibilityLabel={hint === label ? boxName(label, text) : label}
      placeholder={hint}
      placeholderTextColor={theme.textTertiary}
      selectionColor={theme.accentBlue}
      multiline
      {...(words ? {} : { value: text })}
      onChangeText={change}
      onSelectionChange={(e) => (cursor.current = { text: latest.current, at: e.nativeEvent.selection.end })}
      style={[s.input, under ? { flexShrink: 1, minHeight: LINE * scale + 22 } : s.fill, { color: theme.textPrimary, maxHeight: 6 * LINE * scale + 22 }]}
    >
      {words && (
        <Text>
          {text.slice(0, words.start)}
          <Text style={{ color: theme.textSecondary, fontStyle: "italic" }}>{text.slice(words.start, words.end)}</Text>
          {text.slice(words.end)}
        </Text>
      )}
    </TextInput>
  );
  return (
    <SendCommand
      title={button}
      onSendCommand={() => {
        if (voice ? canSendVoice(voice) : ready) onSend();
      }}
      style={[s.box, { backgroundColor: theme.surface1, borderColor: voice?.phase === "recording" ? theme.statusDanger : theme.borderColor }]}
    >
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
      {/* While it listens the text has the width, and the line for that is under it. The field stays where it is, with its keyboard. */}
      {!(under && voice) && (
        <View testID="box-buttons" style={[s.line, under && s.apart]}>
          {lead && !voice && (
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
          {!voice && (
            <View style={s.right}>
              {mic && <Microphone disabled={busy} onPress={() => mic.onStart(cursor.current?.text === text ? cursor.current.at : undefined)} />}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={button}
                accessibilityState={{ disabled: !ready, busy }}
                disabled={!ready}
                hitSlop={8}
                onPress={onSend}
                style={({ pressed }) => [s.round, { width: size, height: size, backgroundColor: ready ? theme.actionBg : theme.surface3 }, pressed && s.pressed]}
              >
                <Glyph icon={sendIcon} size={18} color={ready ? "actionFg" : "textTertiary"} />
              </Pressable>
            </View>
          )}
        </View>
      )}
      {voice && <VoiceLine voice={voice} onSend={onSend} />}
    </SendCommand>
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
  const { dictation } = session;
  const { voice, note } = useDictation(chat);
  // Whoever leaves the chat, or opens something over it, stops talking to it.
  useFocusEffect(useCallback(() => () => dictation.leave(chat), [dictation, chat]));
  const type = (t: string) => {
    if (dictation.typed(chat, t)) return;
    const typed = threads ? parseLeadingSlashCommand(t) : null;
    const starts = typed?.name === THREAD_COMMAND && typed.hasSeparator;
    session.writing.setDraft(chat, starts ? typed.args : t);
    if (starts) setThread(true);
  };
  // As Desktop: the command alone waits for a message.
  const send = () => {
    const typed = threads ? parseLeadingSlashCommand(session.writing.draft(chat)) : null;
    if (typed?.name !== THREAD_COMMAND) return onSend();
    session.writing.setDraft(chat, typed.args);
    setThread(true);
    if (typed.args.trim()) onSend();
  };
  const latest = useRef(send);
  latest.current = send;
  const sendWords = () => void dictation.stop(true).then((go) => go && latest.current());
  const chips: Chip[] = [];
  if (thread) chips.push({ id: "thread-chip", title: "New thread", close: "Cancel new thread", onClose: () => setThread(false) });
  if (reply) chips.push({ id: "chip", title: `Replying to ${replyingTo(reply.sender, me)}`, text: reply.text, close: "Cancel reply", onClose: () => session.writing.setReply(chat, null) });
  return (
    <>
      {note && <VoiceNote note={note} />}
      <Box
        label={thread ? `${label}, in a new thread` : label}
        placeholder={thread ? THREAD_PLACEHOLDER : label}
        button="Send"
        text={text}
        onText={type}
        busy={sending}
        onSend={voice ? sendWords : send}
        mic={{ voice, onStart: (at) => void dictation.start(chat, at), cursor: () => dictation.takeCursor(chat) }}
        focus={reply?.id}
        open={open}
        chips={chips}
        lead={threads ? { on: thread, onPress: () => setThread(!thread) } : undefined}
      />
    </>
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
  right: { flexDirection: "row", alignItems: "center", gap: 4, marginBottom: 6, marginLeft: "auto" },
  // Its left edge is the box's, so that the text starts close to it.
  lead: { marginLeft: -20, marginRight: -6, alignItems: "center", justifyContent: "center" },
  apart: { justifyContent: "space-between" },
  pressed: { opacity: 0.6 },
});
