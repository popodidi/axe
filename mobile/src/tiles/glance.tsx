/** What a bot-made widget's tile shows: its glance doc (client-core's glance.ts). */
import { glanceAge, tileBlocksFor, tileOf, TILE_LINE, TILE_ROOM, trendPoints, type Glance, type TilePicture } from "@axe-os/client-core";
import type { PinSize } from "@axe-os/api-types";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Image, StyleSheet, useColorScheme, View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";
import { keptPicture, type KeptPicture } from "../files-kept";
import { useNow } from "../hooks";
import { session } from "../session";
import { useTheme } from "../theme";
import { T } from "../ui/text";
import { Parts, sayParts, Title, useTileScale, WORDS } from "./parts";

/** From the line's points to the edge of its place. */
const END = 4;

/** A number's last values as a line, with a dot at the newest. */
export function Trend({ values, width, height }: { values: readonly number[]; width: number; height: number }) {
  const theme = useTheme();
  const { d, end } = useMemo(() => {
    const at = trendPoints(values, width, height, END);
    return { d: `M${at.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}`, end: at.at(-1)! };
  }, [values, width, height]);
  return (
    <Svg width={width} height={height} testID="trend">
      <Path d={d} stroke={theme.accentBlue} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" fill="none" />
      <Circle cx={end[0]} cy={end[1]} r={3.2} fill={theme.accentBlue} />
    </Svg>
  );
}

const themeOf = (scheme: ReturnType<typeof useColorScheme>) => (scheme === "light" ? "light" : "dark");

/** The widget's own picture, whole, in at most `width` x `height`. The last one stays until the next is here. */
export function Picture({ picture, width, height, inSight, onBad }: { picture: TilePicture; width: number; height: number; inSight: boolean; onBad: (sha256: string) => void }) {
  const { sha256 } = picture[themeOf(useColorScheme())];
  const [got, setGot] = useState<KeptPicture | null>(null);
  useEffect(() => {
    if (!inSight) return;
    const ac = new AbortController();
    keptPicture(sha256, () => session.file(sha256, ac.signal)).then(
      (p) => !ac.signal.aborted && setGot(p),
      () => !ac.signal.aborted && onBad(sha256),
    );
    return () => ac.abort();
  }, [sha256, inSight, onBad]);
  if (!got) return <View style={{ height }} />;
  const by = Math.min(width / got.width, height / got.height);
  return <Image testID="tile-picture" source={{ uri: got.uri }} fadeDuration={0} resizeMethod="resize" onError={() => onBad(sha256)} style={{ width: got.width * by, height: got.height * by }} />;
}

/** `none`: what stands there when nothing of it can be shown. */
export function GlanceTile({ glance, title, size, width, inSight, label, none }: { glance: Glance; title: string; size: PinSize; width: number; inSight: boolean; label: (words: string) => void; none: ReactElement }) {
  const scheme = useColorScheme();
  const scale = useTileScale();
  const beat = useNow(inSight && glance.staleMs !== null ? 60_000 : null);
  const age = glanceAge(glance, Math.max(beat, Date.now()));
  // A picture that cannot be shown leaves its place to the next block; it is tried again with a new doc, and when home is seen again.
  const [bad, setBad] = useState<readonly string[]>([]);
  useEffect(() => setBad((b) => (b.length ? [] : b)), [glance, inSight]);
  const onBad = useMemo(() => (sha256: string) => setBad((b) => [...b, sha256]), []);
  const large = scale > 1.3;
  const theme = themeOf(scheme);
  const { side, parts, of } = useMemo(() => {
    const blocks = tileBlocksFor(glance, size).filter((b) => b.type !== "picture" || !bad.includes(b[theme].sha256));
    return tileOf(blocks, size, TILE_ROOM[size] + (large && (size === "wide" || size === "2x1") ? TILE_LINE.text : 0));
  }, [glance, bad, theme, size, large]);
  const empty = !side && !parts.length;
  const words = [side?.type === "picture" ? side[theme].alt : "", sayParts(parts, theme), age].filter(Boolean).join(". ");
  useEffect(() => {
    if (!empty) label(words);
  }, [label, words, empty]);
  if (empty) return none;
  const high = 68 * scale;
  return (
    <View style={s.row}>
      <View style={s.fill}>
        <View style={s.top}>
          <Title text={title} />
          {!!age && size !== "small" && <Age age={age} />}
        </View>
        <Parts parts={parts} size={of} age={size === "small" ? age : ""} width={width} inSight={inSight} onBad={onBad} />
      </View>
      {side?.type === "trend" && <Trend values={side.values} width={large ? Math.min(96, width * 0.26) : Math.min(132, width * 0.38)} height={44 * scale} />}
      {side?.type === "picture" && <Picture picture={side} width={width * 0.52} height={high} inSight={inSight} onBad={onBad} />}
    </View>
  );
}

/** Its data is older than the widget says it may be. */
export const Age = ({ age }: { age: string }) => (
  <T {...WORDS} color="accentAmber" numberOfLines={1}>
    {age}
  </T>
);

const s = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: 14 },
  top: { flexDirection: "row", alignItems: "baseline", gap: 8 },
});
