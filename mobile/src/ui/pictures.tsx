/** Chat image attachments: one large, several in a tidy 2-column grid, fixed size so the list never jumps. */
import { radius } from "@axe-os/tokens";
import { memo, useCallback, useContext, useEffect, useState } from "react";
import { Image, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { dropKeptFile, existingKeptThumb, keptThumb } from "../files-kept";
import { blobTarget, Follow, Hold } from "../links";
import { session } from "../session";
import { GUTTER, useTheme } from "../theme";
import { Glyph, reloadIcon } from "./glyphs";
import { T } from "./text";

export type PictureItem = {
  key: string;
  name: string;
  /** Stored blob sha256 for a sent attachment. */
  sha256?: string;
  /** Local file URI for an unsent attachment. */
  uri?: string;
};

const GAP = 4;
const SINGLE_MAX_PX = 640;
const GRID_MAX_PX = 360;
const ERROR_SCALE = 1.6;

/** Fixed grid geometry for a message's pictures, independent of image load state. */
export function pictureLayout(screenWidth: number, own: boolean, count: number) {
  const avail = Math.max(160, screenWidth - 2 * GUTTER);
  // Own messages sit inside a bubble (maxWidth 86%, horizontal padding 16 each side).
  const gridWidth = own ? Math.min(Math.max(140, Math.floor(avail * 0.86) - 32), 280) : Math.min(avail, 300);
  if (count <= 1) {
    return { gridWidth, tileW: gridWidth, tileH: Math.round(gridWidth * 0.75), maxSide: SINGLE_MAX_PX, single: true };
  }
  const tileW = Math.floor((gridWidth - GAP) / 2);
  return { gridWidth, tileW, tileH: tileW, maxSide: GRID_MAX_PX, single: false };
}

type State = { uri: string | null; error: boolean };

const PictureTile = memo(function PictureTile({
  item,
  tileW,
  tileH,
  maxSide,
  single,
}: {
  item: PictureItem;
  tileW: number;
  tileH: number;
  maxSide: number;
  single: boolean;
}) {
  const theme = useTheme();
  const follow = useContext(Follow);
  const hold = useContext(Hold);
  const { sha256, name } = item;
  const [state, setState] = useState<State>(() => {
    if (item.uri) return { uri: item.uri, error: false };
    if (sha256) {
      const kept = existingKeptThumb(sha256, name, maxSide);
      if (kept) return { uri: kept.uri, error: false };
    }
    return { uri: null, error: false };
  });
  const [broken, setBroken] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (item.uri) {
      setState({ uri: item.uri, error: false });
      return;
    }
    if (!sha256) return;
    const ready = existingKeptThumb(sha256, name, maxSide);
    if (ready) {
      setState({ uri: ready.uri, error: false });
      return;
    }
    const ac = new AbortController();
    keptThumb(sha256, name, maxSide, () => session.file(sha256, ac.signal)).then(
      (file) => !ac.signal.aborted && setState({ uri: file.uri, error: false }),
      () => !ac.signal.aborted && setState({ uri: null, error: true }),
    );
    return () => ac.abort();
  }, [item.uri, sha256, name, maxSide, round]);

  const retry = useCallback(() => {
    if (broken && sha256) dropKeptFile(sha256);
    setBroken(false);
    setState({ uri: null, error: false });
    setRound((n) => n + 1);
  }, [broken, sha256]);

  const box = { width: tileW, height: tileH, borderRadius: single ? radius.lg : radius.md };
  const failed = state.error || broken;

  if (failed) {
    return (
      <Pressable
        testID="picture-failed"
        accessibilityRole="button"
        accessibilityLabel={`${name}, failed to load, try again`}
        onPress={retry}
        delayLongPress={350}
        onLongPress={hold}
        style={({ pressed }) => [s.tile, box, s.failed, { backgroundColor: theme.surface2, borderColor: theme.borderColor }, pressed && s.pressed]}
      >
        <Glyph icon={reloadIcon} size={20} color="textSecondary" />
        <T size="small" color="textSecondary" numberOfLines={1} ellipsizeMode="middle" maxFontSizeMultiplier={ERROR_SCALE} style={s.name}>
          {name}
        </T>
        <T size="small" weight="600" color="accentBlue" maxFontSizeMultiplier={ERROR_SCALE}>
          Retry
        </T>
      </Pressable>
    );
  }

  if (sha256) {
    return (
      <Pressable
        testID="picture-tile"
        accessibilityRole="button"
        accessibilityLabel={`${name}, open image`}
        onPress={() => follow(blobTarget(sha256, name))}
        delayLongPress={350}
        onLongPress={hold}
        style={({ pressed }) => [s.tile, box, { backgroundColor: theme.surface2 }, pressed && s.pressed]}
      >
        {state.uri ? (
          <Image
            testID="picture-image"
            source={{ uri: state.uri }}
            resizeMode="cover"
            resizeMethod="resize"
            fadeDuration={0}
            onError={() => setBroken(true)}
            style={StyleSheet.absoluteFill}
          />
        ) : (
          <View testID="picture-loading" style={StyleSheet.absoluteFill} />
        )}
      </Pressable>
    );
  }

  return (
    <View testID="picture-tile" accessible accessibilityRole="image" accessibilityLabel={name} style={[s.tile, box, { backgroundColor: theme.surface2 }]}>
      {state.uri && <Image testID="picture-image" source={{ uri: state.uri }} resizeMode="cover" resizeMethod="resize" fadeDuration={0} style={StyleSheet.absoluteFill} />}
    </View>
  );
});

export function Pictures({ items, own }: { items: readonly PictureItem[]; own: boolean }) {
  const { width } = useWindowDimensions();
  if (!items.length) return null;
  const { gridWidth, tileW, tileH, maxSide, single } = pictureLayout(width, own, items.length);
  return (
    <View testID="pictures" style={[s.grid, { width: gridWidth }]}>
      {items.map((item) => (
        <PictureTile key={item.key} item={item} tileW={tileW} tileH={tileH} maxSide={maxSide} single={single} />
      ))}
    </View>
  );
}

const s = StyleSheet.create({
  grid: { flexDirection: "row", flexWrap: "wrap", gap: GAP },
  tile: { overflow: "hidden" },
  failed: { borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center", paddingHorizontal: 10, gap: 4 },
  name: { maxWidth: "100%", textAlign: "center" },
  pressed: { opacity: 0.7 },
});
