/** The message box: it grows with the text, and the draft is saved as it is typed. Above the text, that it starts a new thread, the message a reply is to, and the files that go with it. */
import { attachmentRoom, heldBack, LONG_PASTE_THRESHOLD, parseLeadingSlashCommand, replyingTo, THREAD_COMMAND, THREAD_PLACEHOLDER, TOO_MANY_ATTACHMENTS, VOICE_STATE } from "@axe-os/client-core";
import type { ChatMessage } from "@axe-os/api-types";
import { actionIcons, controlHeight, headerIcons } from "@axe-os/tokens";
import { useFocusEffect } from "expo-router";
import { useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type ComponentRef } from "react";
import { AppState, Keyboard, Platform, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { PasteView } from "../../modules/attach";
import { SendCommand } from "../../modules/send-command";
import type { Attached } from "../attachments";
import type { Voice } from "../dictation";
import { useDictation, useDraft, useFiles, useReply, useThreadMode, useWaiting } from "../hooks";
import { EditorFocus } from "../pane";
import { NOT_PASTED, pickFor, type PickNote, type Source } from "../pick";
import { session } from "../session";
import { store } from "../store";
import { useTheme } from "../theme";
import type { Box as At } from "../writing";
import { AttachSheet, FileNote, Files } from "./attach";
import { canSendVoice, Microphone, VoiceLine, VoiceNote } from "./dictation";
import { Glyph, plusIcon, sendIcon, useScale } from "./glyphs";
import { boxName } from "./field";
import { T } from "./text";

const LINE = 22;
const SEND = 36;
/** From this text size on, the buttons stand under an empty box's words too: beside them they would leave room for a few letters only. */
const UNDER = 1.3;
/** What stands above the text grows this far, to leave the text its room. */
const CHIP = 1.6;

type Chip = { id: string; title: string; text?: string; close: string; onClose: () => void };
/** The button at the left; pressed on, it opens the keyboard. */
type Lead = { on: boolean; onPress: () => void };
/** The microphone, while it listens its state; `cursor`: where the words went, once. */
type Mic = { voice: Voice | null; onStart: (cursor: number | undefined) => void; cursor: () => number | undefined };
/** What goes with the text. */
type With = { list: readonly Attached[]; onAdd: () => void; onRetry: (id: string) => void; onRemove: (id: string) => void; onText: (id: string) => void; onPasted: ComponentProps<typeof PasteView>["onPasted"]; onLong: (text: string) => void };
type BoxProps = { label: string; placeholder?: string; button: string; text: string; onText: (t: string) => void; busy: boolean; onSend: () => void; chips?: Chip[]; lead?: Lead; mic?: Mic; files?: With; /** The keyboard opens when this changes to something. */ focus?: number; /** The keyboard opens with the box. */ open?: boolean };

function Box({ label, placeholder = label, button, text, onText, busy, onSend, chips = [], lead, mic, files, focus, open = false }: BoxProps) {
  const theme = useTheme();
  const scale = useScale(3);
  const size = SEND * useScale(1.4);
  const { fontScale } = useWindowDimensions();
  const voice = mic?.voice ?? null;
  const [writing, setWriting] = useState(false);
  const ready = (!!text.trim() || !!files?.list.length) && !busy;
  // Whoever writes has the whole width, with the buttons under it: nothing moves as the text grows, or as dictation starts and stops.
  const under = !!files && (writing || !!text || !!files.list.length || !!voice || fontScale >= UNDER);
  // The buttons keep their place at the bottom. In an empty box its words stand between them.
  const line = Math.max(size, controlHeight.touch) + 6;
  const cell = size + 8;
  const beside = under ? {} : { marginLeft: ((files ? 1 : 0) + (lead ? 1 : 0)) * cell - (files ? 14 : 0), marginRight: size + (mic ? size + 4 : 0) + 8 };
  const above = under ? 13 : (line - LINE * scale) / 2;
  const below = under ? 4 : above;
  const least = LINE * scale + above + below;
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
  // A long text that a keyboard wrote and that does not stay. Android keeps the field at its height unless it was the value once.
  const [passing, setPassing] = useState<string | null>(null);
  useEffect(() => setPassing(null), [passing]);
  const passed = useRef({ text: "", at: 0 });
  const latest = useRef(text);
  latest.current = text;
  // An iPhone measures the field with the text it had before, and again only when its style changes. A text that was not typed into it (none, once sent) would keep the height of the last one.
  const shown = passing ?? text;
  const typed = useRef(shown);
  const [again, setAgain] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "ios" || typed.current === shown) return;
    typed.current = shown;
    setAgain((a) => !a);
  }, [shown]);
  const change = (t: string) => {
    typed.current = t;
    // Some keyboards write what they paste as if it was typed.
    if (files && t.length - latest.current.length >= LONG_PASTE_THRESHOLD - 1) {
      const long = insertion(latest.current, t, cursor.current?.at);
      if (long.length >= LONG_PASTE_THRESHOLD) {
        setPassing(t);
        // Gboard writes the last line break after the rest, while the field still holds it all.
        const { text: before, at } = passed.current;
        if (before && Date.now() - at < 1000 && t.includes(before)) {
          const rest = t.replace(before, () => "");
          return rest.replace(/\s/g, "") === latest.current.replace(/\s/g, "") ? undefined : onText(rest);
        }
        passed.current = { text: long, at: Date.now() };
        return files.onLong(long);
      }
    }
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
      ref={input}
      accessibilityLabel={hint === label ? boxName(label, text) : label}
      placeholder={hint}
      placeholderTextColor={theme.textTertiary}
      selectionColor={theme.accentBlue}
      multiline
      {...(words ? {} : { value: shown })}
      onChangeText={change}
      onFocus={() => {
        setWriting(true);
        editing(true);
      }}
      onBlur={() => {
        setWriting(false);
        editing(false);
      }}
      onSelectionChange={(e) => (cursor.current = { text: latest.current, at: e.nativeEvent.selection.end })}
      style={[s.input, { color: theme.textPrimary, paddingTop: above, paddingBottom: below, minHeight: least + (again ? 0.01 : 0), maxHeight: least + 5 * LINE * scale }]}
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
      {!!files?.list.length && <Files files={files.list} onRetry={files.onRetry} onRemove={files.onRemove} onText={files.onText} />}
      {/* One field in one place, whatever stands around it: it keeps its keyboard. */}
      <PasteView longText={files ? LONG_PASTE_THRESHOLD : Number.MAX_SAFE_INTEGER} onPasted={(e) => files?.onPasted(e)} style={[s.field, { minHeight: least }, beside]}>
        {field}
      </PasteView>
      {!voice && (
        <View testID="box-buttons" pointerEvents="box-none" style={[s.line, { height: line, marginTop: under ? 0 : -line }]}>
          {files && (
            <Pressable testID="attach-button" accessibilityRole="button" accessibilityLabel="Add photos and files" onPress={files.onAdd} style={({ pressed }) => [s.lead, { width: cell, height: line }, pressed && s.pressed]}>
              <Glyph icon={plusIcon} size={20} color="textSecondary" />
            </Pressable>
          )}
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
              style={({ pressed }) => [s.lead, { width: cell, height: line }, pressed && s.pressed]}
            >
              {/* A view of its own from the start: Android draws one that comes with its colour without round corners. */}
              <View collapsable={false} style={[s.round, { width: size, height: size, backgroundColor: lead.on ? theme.accentBlueBg : "transparent" }]}>
                <Glyph icon={actionIcons.thread} size={20} color={lead.on ? "accentBlue" : "textTertiary"} />
              </View>
            </Pressable>
          )}
          <View pointerEvents="box-none" style={s.right}>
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
        </View>
      )}
      {voice && <VoiceLine voice={voice} height={line} onSend={onSend} />}
    </SendCommand>
  );
}

/** What one change put into a text whose cursor was at most at `to`. */
function insertion(from: string, now: string, to = from.length): string {
  let start = 0;
  while (start < to && from[start] === now[start]) start++;
  let end = 0;
  while (end < from.length - start && from[from.length - 1 - end] === now[now.length - 1 - end]) end++;
  return now.slice(start, now.length - end);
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
  const files = useFiles(chat);
  const waiting = useWaiting(chat);
  const [adding, setAdding] = useState(false);
  const [filed, setFiled] = useState<PickNote | null>(null);
  const { writing } = session;
  const setThread = (on: boolean) => session.writing.setThread(chat, on);
  const { dictation } = session;
  const { voice, note } = useDictation(chat);
  // Whoever leaves the chat, or opens something over it, stops talking to it.
  useFocusEffect(useCallback(() => () => dictation.leave(chat), [dictation, chat]));
  const type = (t: string) => {
    setFiled(null);
    if (dictation.typed(chat, t)) return;
    const typed = threads ? parseLeadingSlashCommand(t) : null;
    const starts = typed?.name === THREAD_COMMAND && typed.hasSeparator;
    session.writing.setDraft(chat, starts ? typed.args : t);
    if (starts) setThread(true);
  };
  const say = (text: string | null) => setFiled(text ? { text } : null);
  // Files on their way go with the message they were added to: it waits for them.
  const go = () => {
    const now = writing.files(chat);
    const held = heldBack(now);
    say(null);
    if (!held) return onSend();
    if (now.every((f) => f.status !== "failed" || f.cut)) return writing.sendWhenReady(chat, () => whole.current());
    say(held);
  };
  const whole = useRef(onSend);
  whole.current = onSend;
  // As Desktop: the command alone waits for a message.
  const send = () => {
    const typed = threads ? parseLeadingSlashCommand(writing.draft(chat)) : null;
    if (typed?.name !== THREAD_COMMAND) return go();
    writing.setDraft(chat, typed.args);
    setThread(true);
    if (typed.args.trim() || files.length) go();
  };
  const room = () => attachmentRoom(writing.files(chat));
  const add = () => {
    if (!room()) return say(TOO_MANY_ATTACHMENTS);
    // The keyboard would stand over the sheet.
    Keyboard.dismiss();
    setAdding(true);
  };
  const pick = async (from: Source) => {
    say(null);
    const { picked, note: why } = await pickFor(store, chat, from, room());
    const more = picked.length ? writing.addFiles(chat, picked) : null;
    if (more || why) setFiled(more ? { text: more } : why!);
  };
  const paste = (text: string) => void writing.addText(chat, text).then(say);
  const pasted: With["onPasted"] = ({ nativeEvent: { files: pictures = [], text: long, failed } }) => {
    if (long !== undefined) return paste(long);
    say(writing.addFiles(chat, pictures.map((p) => ({ ...p, photo: true, temp: true }))) ?? (failed ? NOT_PASTED : null));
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
      {waiting ? <FileNote text="It is sent as soon as the upload is done." onCancel={() => writing.hold(chat)} /> : filed && <FileNote {...filed} />}
      <Box
        label={thread ? `${label}, in a new thread` : label}
        placeholder={thread ? THREAD_PLACEHOLDER : label}
        button="Send"
        text={text}
        onText={type}
        busy={sending || waiting}
        onSend={voice ? sendWords : send}
        mic={{ voice, onStart: (at) => void dictation.start(chat, at), cursor: () => dictation.takeCursor(chat) }}
        files={{ list: files, onAdd: add, onRetry: (id) => writing.retryFile(chat, id), onRemove: (id) => writing.removeFile(chat, id), onText: (id) => void writing.asText(chat, id), onPasted: pasted, onLong: paste }}
        focus={reply?.id}
        open={open}
        chips={chips}
        lead={threads ? { on: thread, onPress: () => setThread(!thread) } : undefined}
      />
      <AttachSheet open={adding} onClose={() => setAdding(false)} onPick={(from) => void pick(from)} />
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
  line: { flexDirection: "row", alignItems: "center", marginLeft: -16 },
  field: { flexShrink: 1 },
  chip: { flexDirection: "row", alignItems: "center", paddingTop: 6 },
  fill: { flex: 1 },
  close: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center", marginRight: -4 },
  input: { fontSize: 17, lineHeight: LINE, paddingHorizontal: 0, flexShrink: 1, textAlignVertical: "center" },
  round: { borderRadius: 2 * SEND, alignItems: "center", justifyContent: "center" },
  right: { flexDirection: "row", alignItems: "center", gap: 4, marginLeft: "auto" },
  lead: { alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
