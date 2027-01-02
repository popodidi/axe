/** What goes with a message, in its box: the sheet the + opens, the thumbnails above the text, and a line that says what became of it. */
import { byteSize } from "@axe-os/client-core";
import { controlHeight, headerIcons, kindIcons, radius, type Icon } from "@axe-os/tokens";
import { useEffect, useRef, type ComponentRef } from "react";
import { Image, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { uriOf, type Attached } from "../attachments";
import type { Source } from "../pick";
import { GUTTER, useTheme } from "../theme";
import { cameraIcon, Glyph, photosIcon, reloadIcon, useScale } from "./glyphs";
import { T } from "./text";

const WORDS = 1.6;
const SOURCES: { from: Source; label: string; icon: Icon }[] = [
  { from: "photos", label: "Photos", icon: photosIcon },
  { from: "camera", label: "Camera", icon: cameraIcon },
  { from: "files", label: "Files", icon: kindIcons.blob },
];
/** An iPhone says when the sheet is gone; where it does not, this long is enough. */
const GONE_MS = 700;

/** Three ways to add something. The systems' pickers open once the sheet is gone: an iPhone shows one thing at a time. */
export function AttachSheet({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (from: Source) => void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const next = useRef<Source | null>(null);
  const go = () => {
    const from = next.current;
    next.current = null;
    if (from) onPick(from);
  };
  const choose = (from: Source) => {
    next.current = from;
    onClose();
    if (Platform.OS === "ios") setTimeout(go, GONE_MS);
    else go();
  };
  return (
    <Modal visible={open} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose} onDismiss={go}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={[StyleSheet.absoluteFill, s.dim]} />
      <View testID="attach-sheet" accessibilityViewIsModal accessibilityRole="menu" accessibilityLabel="Add to your message" style={[s.sheet, { backgroundColor: theme.surface1, paddingBottom: insets.bottom + 16 }]}>
        <View style={s.sources}>
          {SOURCES.map(({ from, label, icon }) => (
            <Pressable key={from} testID={`attach-${from}`} accessibilityRole="menuitem" accessibilityLabel={label} onPress={() => choose(from)} style={({ pressed }) => [s.source, { backgroundColor: theme.surface2 }, pressed && s.pressed]}>
              <Glyph icon={icon} size={26} color="textPrimary" />
              <T size="row" weight="500" numberOfLines={1} maxFontSizeMultiplier={WORDS}>
                {label}
              </T>
            </Pressable>
          ))}
        </View>
      </View>
    </Modal>
  );
}

type Actions = { onRetry: (id: string) => void; onRemove: (id: string) => void; /** Puts a long pasted text into the field. */ onText: (id: string) => void };
const TILE = 68;
const CARD = 200;

function Tile({ file, onRetry, onRemove, onText }: { file: Attached } & Actions) {
  const theme = useTheme();
  const scale = useScale(WORDS);
  const { id, name, status, part } = file;
  const failed = status === "failed";
  const busy = status === "uploading";
  const uri = file.image ? uriOf(file) : undefined;
  const title = file.pasted ?? name;
  const again = failed && !!file.file;
  const text = status === "ready" && file.pasted !== undefined;
  // All of it sent: the server still has to answer.
  const percent = busy && part && part < 1 ? `${Math.floor(part * 100)}%` : "";
  const state = failed ? "Not uploaded" : busy ? `Uploading ${percent}`.trim() : text ? "Show in text field" : (byteSize(file.size) ?? "");
  const press = again ? () => onRetry(id) : text ? () => onText(id) : undefined;
  return (
    <View testID={`file-${status}`}>
      <Pressable
        accessible
        accessibilityRole={press ? "button" : uri ? "image" : "text"}
        accessibilityLabel={`${title}, ${again ? "not uploaded, try again" : state}`}
        accessibilityState={{ busy }}
        disabled={!press}
        onPress={press}
        style={({ pressed }) => [s.tile, { height: TILE * scale, width: (uri ? TILE : CARD) * scale, backgroundColor: theme.surface2, borderColor: failed ? theme.statusDanger : theme.borderColor }, pressed && s.pressed]}
      >
        {uri ? (
          <>
            <Image source={{ uri }} resizeMode="cover" resizeMethod="resize" style={StyleSheet.absoluteFill} />
            {status !== "ready" && <View style={[StyleSheet.absoluteFill, s.veil, { backgroundColor: theme.surface1 }]} />}
            {again && <Glyph icon={reloadIcon} size={22} color="textPrimary" />}
          </>
        ) : (
          <View style={s.card}>
            <Glyph icon={again ? reloadIcon : kindIcons.blob} size={20} color={failed ? "statusDanger" : "textSecondary"} />
            <View style={s.words}>
              <T size="sub" weight="600" numberOfLines={1} ellipsizeMode={file.pasted === undefined ? "middle" : "tail"} maxFontSizeMultiplier={WORDS}>
                {title}
              </T>
              <T size="small" numberOfLines={1} color={failed ? "statusDanger" : text ? "accentBlue" : "textTertiary"} maxFontSizeMultiplier={WORDS}>
                {state}
              </T>
            </View>
          </View>
        )}
        {/* Not the system's spinner: with animations off it is a still round arrow, which reads as "try again". */}
        {busy && (
          <View style={[s.bar, { backgroundColor: theme.surface1 }]}>
            <View style={[s.done, { width: `${Math.max(8, (part ?? 0) * 100)}%`, backgroundColor: theme.textPrimary }]} />
          </View>
        )}
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${name}`} hitSlop={{ top: 12, right: 12 }} onPress={() => onRemove(id)} style={({ pressed }) => [s.remove, pressed && s.pressed]}>
        <View style={[s.cross, { backgroundColor: theme.actionBg, borderColor: theme.surface1 }]}>
          <Glyph icon={headerIcons.close} size={10} color="actionFg" />
        </View>
      </Pressable>
    </View>
  );
}

/** Above the text: what goes with it, and why something did not get to the server. */
export function Files({ files, ...actions }: { files: readonly Attached[] } & Actions) {
  const failed = files.filter((f) => f.status === "failed");
  const [first] = failed;
  const why = first && (failed.length > 1 ? `${failed.length} files are not uploaded: ${first.error}` : first.error?.includes(first.name) ? first.error : `${first.name}: ${first.error}`);
  const again = failed.filter((f) => f.file);
  const strip = useRef<ComponentRef<typeof ScrollView>>(null);
  const many = useRef(files.length);
  useEffect(() => {
    const more = files.length > many.current;
    many.current = files.length;
    if (!more) return;
    // The newest one in sight, once it has its place.
    const t = setTimeout(() => strip.current?.scrollToEnd({ animated: true }), 150);
    return () => clearTimeout(t);
  }, [files.length]);
  return (
    <View testID="files">
      <ScrollView
        ref={strip}
        horizontal
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={s.strip}
        accessibilityLabel="Attachments"
      >
        {files.map((f) => (
          <Tile key={f.id} file={f} {...actions} />
        ))}
      </ScrollView>
      {!!why && <Line text={why} danger label={again.length ? "Retry" : undefined} onPress={() => again.forEach((f) => actions.onRetry(f.id))} />}
    </View>
  );
}

/** A line in the box, with what helps. */
function Line({ text, danger = false, label, onPress }: { text: string; danger?: boolean; label?: string; onPress?: () => void }) {
  return (
    <View style={s.line}>
      <T size="small" color={danger ? "statusDanger" : "textSecondary"} accessibilityLiveRegion="polite" maxFontSizeMultiplier={2} style={s.words}>
        {text}
      </T>
      {!!label && (
        <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [s.action, pressed && s.pressed]}>
          <T size="small" weight="600" color="accentBlue" maxFontSizeMultiplier={2}>
            {label}
          </T>
        </Pressable>
      )}
    </View>
  );
}

/** Over the box: why nothing was added or sent. */
export const FileNote = ({ text, settings = false, onCancel }: { text: string; settings?: boolean; /** It waits for something. */ onCancel?: () => void }) => (
  <View testID="file-note" style={s.note}>
    <Line text={text} label={settings ? "Open Settings" : onCancel ? "Cancel" : undefined} onPress={settings ? () => void Linking.openSettings() : onCancel} />
  </View>
);

const s = StyleSheet.create({
  dim: { backgroundColor: "rgba(0, 0, 0, 0.5)" },
  sheet: { position: "absolute", left: 0, right: 0, bottom: 0, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: GUTTER, paddingTop: GUTTER },
  sources: { flexDirection: "row", gap: 10 },
  source: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8, minHeight: 2 * controlHeight.touch, paddingVertical: 14, borderRadius: radius.lg },
  strip: { gap: 8, paddingTop: 12, paddingRight: 12 },
  tile: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  veil: { opacity: 0.65 },
  bar: { position: "absolute", left: 10, right: 10, bottom: 10, height: 4, borderRadius: 2, overflow: "hidden" },
  done: { height: 4, borderRadius: 2 },
  card: { flex: 1, width: "100%", flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 12, paddingRight: 28 },
  words: { flex: 1 },
  // The cross stands at the corner; the finger has the whole corner.
  remove: { position: "absolute", top: 0, right: 0, width: 32, height: 32, alignItems: "flex-end", padding: 4 },
  cross: { width: 22, height: 22, borderRadius: 11, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  line: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: controlHeight.touch, paddingRight: 10 },
  action: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  note: { paddingHorizontal: GUTTER },
  pressed: { opacity: 0.6 },
});
