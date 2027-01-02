/** Dictation in the message box: the microphone, the line under the text while it listens, the languages, and why it did not work. */
import { VOICE_STATE } from "@axe-os/client-core";
import { actionIcons, controlHeight, headerIcons } from "@axe-os/tokens";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Animated, Easing, Linking, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import type { Language, Languages } from "../../modules/dictation";
import { NO_ENGINE, type Note, type Voice } from "../dictation";
import { session } from "../session";
import { useStill } from "../tiles/graph";
import { GUTTER, useTheme } from "../theme";
import type { Box } from "../writing";
import { Glyph, sendIcon, stopIcon, useScale } from "./glyphs";
import { Menu, MenuItem } from "./menu";
import { T } from "./text";

const SIZE = 36;
const WORDS = 1.6;
/** As on Desktop: the middle bars are the highest. */
const BARS = [0.45, 0.75, 1, 0.75, 0.45];
const LOW = 0.15;

function Meter() {
  const theme = useTheme();
  const still = useStill();
  const level = useRef(new Animated.Value(0)).current;
  useEffect(
    () => session.dictation.meter((to) => Animated.timing(level, { toValue: to, duration: 100, easing: Easing.out(Easing.quad), useNativeDriver: true }).start()),
    [level],
  );
  return (
    <View testID="voice-meter" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={s.meter}>
      {BARS.map((share, i) => (
        // Under reduced motion the bars darken with the level instead.
        <Animated.View
          key={i}
          style={[
            s.bar,
            { backgroundColor: theme.textSecondary },
            still
              ? { opacity: level.interpolate({ inputRange: [0, 1], outputRange: [0.3, 1] }), transform: [{ scaleY: share }] }
              : { transform: [{ scaleY: level.interpolate({ inputRange: [0, LOW / share, 1], outputRange: [LOW, LOW, share] }) }] },
          ]}
        />
      ))}
    </View>
  );
}

/** A round button in the box. */
export function Tool({ id, label, icon, disabled = false, filled = false, onPress }: { id?: string; label: string; icon: Parameters<typeof Glyph>[0]["icon"]; disabled?: boolean; /** Send's look. */ filled?: boolean; onPress: () => void }) {
  const theme = useTheme();
  const size = SIZE * useScale(1.4);
  const look = { width: size, height: size, backgroundColor: !filled ? "transparent" : disabled ? theme.surface3 : theme.actionBg };
  return (
    <Pressable testID={id} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }} onPress={onPress} style={({ pressed }) => [s.round, look, pressed && s.pressed]}>
      <Glyph icon={icon} size={filled ? 18 : 20} color={disabled ? "textTertiary" : filled ? "actionFg" : "textSecondary"} />
    </Pressable>
  );
}

export const Microphone = ({ disabled, onPress }: { disabled: boolean; onPress: () => void }) => <Tool id="voice-button" label="Start voice input" icon={actionIcons.mic} disabled={disabled} onPress={onPress} />;

export const canSendVoice = (voice: Voice) => voice.phase !== "starting";

/** Under the text while it listens: the level, the language, Cancel, Stop and Send. */
export function VoiceLine({ voice, height, onSend }: { voice: Voice; height: number; onSend: () => void }) {
  const [menu, setMenu] = useState<number | null>(null);
  const recording = voice.phase === "recording";
  const { dictation } = session;
  return (
    <View testID="voice-line" style={[s.line, { minHeight: height }]}>
      <View accessible accessibilityLiveRegion="polite" accessibilityLabel={VOICE_STATE[voice.phase]}>
        {voice.phase === "transcribing" ? <ActivityIndicator size="small" style={s.meter} /> : <Meter />}
      </View>
      <View style={s.fill}>
        {voice.language && (
          <Pressable
            testID="voice-language"
            accessibilityRole="button"
            accessibilityLabel={`Language: ${voice.language.name}`}
            disabled={!recording}
            onPress={(e) => setMenu(e.nativeEvent.pageY)}
            style={({ pressed }) => [s.language, pressed && s.pressed]}
          >
            <T size="small" color="textTertiary" numberOfLines={1} maxFontSizeMultiplier={WORDS} style={s.shrink}>
              {voice.language.name}
            </T>
            <Glyph icon={actionIcons.chevronDown} size={12} />
          </Pressable>
        )}
      </View>
      <Tool label={voice.phase === "transcribing" ? "Cancel transcription" : "Cancel voice input"} icon={headerIcons.close} onPress={() => dictation.cancel()} />
      <Tool label="Stop and edit" icon={stopIcon} disabled={!recording} onPress={() => void dictation.stop()} />
      <Tool label="Send" icon={sendIcon} filled disabled={!canSendVoice(voice)} onPress={onSend} />
      {menu !== null && <LanguageMenu box={voice.box} now={voice.language?.id} at={menu} onClose={() => setMenu(null)} />}
    </View>
  );
}

/** The languages this phone can use, near the finger that asked for them. */
function LanguageMenu({ box, now, at, onClose }: { box: Box; now?: string; at: number; onClose: () => void }) {
  const [known, setKnown] = useState<Languages | null>(null);
  const { height } = useWindowDimensions();
  useEffect(() => {
    let live = true;
    void session.dictation.languages().then((l) => live && setKnown(l), onClose);
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!known) return null;
  const sorted = (languages: Language[]) => [...languages].sort((a, b) => a.name.localeCompare(b.name));
  const all = sorted(known.all ?? [known.phone]);
  return (
    <Menu label="Language" at={Math.min(at, height)} over={at - controlHeight.touch / 2} side="left" onClose={onClose}>
      <T size="sub" color="textTertiary" style={s.heading}>
        {known.reserved ? "Dictation stays on this iPhone." : "Languages this phone understands by itself. Add more in the phone's settings."}
      </T>
      {all.map((l) => (
        <MenuItem key={l.id} icon={l.id === now ? check : []} label={l.name} selected={l.id === now} onPress={() => void session.dictation.choose(box, l.id)} />
      ))}
      {!!known.reserved?.length && (
        <>
          <T size="sub" color="textTertiary" style={s.heading}>
            Release a language to let iOS remove it when no app needs it.
          </T>
          {sorted(known.reserved).map((l) => (
            <MenuItem key={l.id} icon={headerIcons.close} label={`Release ${l.name}`} onPress={() => void session.dictation.release(box, l)} />
          ))}
        </>
      )}
      {known.reserved && sorted(known.more).map((l) => (
        <MenuItem key={l.id} icon={actionIcons.chevronDown} label={l.name} note="Download from Apple" onPress={() => session.dictation.offerDownload(box, l)} />
      ))}
    </Menu>
  );
}
const check = [["path", { d: "M3.5 8.5 6.5 11.5 12.5 4.5" }]] as const;

/** Why there is no dictation, with what helps. */
export function VoiceNote({ note }: { note: Note }) {
  const [menu, setMenu] = useState<number | null>(null);
  const { text, action, box } = note;
  const button = (label: string, go: (y: number) => void) => (
    <Pressable accessibilityRole="button" onPress={(e) => go(e.nativeEvent.pageY)} style={({ pressed }) => [s.action, pressed && s.pressed]}>
      <T size="sub" weight="600" color="accentBlue" maxFontSizeMultiplier={2}>
        {label}
      </T>
    </Pressable>
  );
  return (
    <View style={s.note} testID="voice-note">
      <T size="sub" color="textSecondary" accessibilityLiveRegion="polite" maxFontSizeMultiplier={text === NO_ENGINE ? WORDS : 2}>
        {text}
      </T>
      {action === "settings" && button("Open Settings", () => void Linking.openSettings())}
      {action === "cancel" && button("Cancel download", () => session.dictation.cancelDownload())}
      {typeof action === "object" && button(action.retry ? "Retry download" : `Download ${action.download.name}`, () => void session.dictation.download(box, action.download))}
      {(action === "language" || note.choose) && button("Choose a language", setMenu)}
      {menu !== null && <LanguageMenu box={box} at={menu} onClose={() => setMenu(null)} />}
    </View>
  );
}

const s = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: 6 },
  fill: { flex: 1, alignItems: "flex-start" },
  shrink: { flexShrink: 1 },
  meter: { width: 27, height: 20, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3 },
  bar: { width: 3, height: "100%", borderRadius: 2 },
  round: { borderRadius: 2 * SIZE, alignItems: "center", justifyContent: "center" },
  language: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: controlHeight.touch, paddingHorizontal: 6, maxWidth: "100%" },
  heading: { paddingHorizontal: GUTTER, paddingTop: 6, paddingBottom: 8 },
  note: { paddingHorizontal: GUTTER, paddingBottom: 10 },
  action: { minHeight: controlHeight.touch, justifyContent: "center", alignSelf: "flex-start" },
  pressed: { opacity: 0.6 },
});
