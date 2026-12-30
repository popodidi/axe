/** What a tile is drawn with: its title, and the parts of a widget's blocks that fit its size. */
import { TILE_LINE, type TilePart } from "@axe-os/client-core";
import type { PinSize } from "@axe-os/api-types";
import { StyleSheet, View } from "react-native";
import { SignOf, wordColor } from "../item/blocks";
import { useTheme } from "../theme";
import { useScale } from "../ui/glyphs";
import { T } from "../ui/text";
import { MOST } from "./layout";

export const useTileScale = () => useScale(MOST);

/** A tile's quiet words. */
export const WORDS = { size: "sub", maxFontSizeMultiplier: MOST } as const;

export const Title = ({ text }: { text: string }) => (
  <T {...WORDS} weight="500" color="textSecondary" numberOfLines={1} style={s.title}>
    {text}
  </T>
);

/** The words of the parts, for a screen reader. */
export const sayParts = (parts: readonly TilePart[]): string =>
  parts
    .map((p) =>
      p.type === "stats"
        ? p.items.map((i) => `${i.value ?? "not known yet"} ${i.label}`).join(", ")
        : p.type === "heading"
          ? [p.text, p.aside].filter(Boolean).join(", ")
          : p.type === "row"
            ? [p.title, p.end].filter(Boolean).join(", ")
            : p.type === "bar"
              ? `${p.bar.label} ${p.bar.text}`
              : p.type === "text"
                ? p.text
                : "Loading…",
    )
    .join(". ");

function Part({ part: p, size }: { part: TilePart; size: PinSize }) {
  const theme = useTheme();
  const scale = useTileScale();
  switch (p.type) {
    case "stats":
      return (
        // Numbers whose words do not fit whole go to a second line, which is not seen.
        <View style={[s.stats, { height: (TILE_LINE.stats + 1) * scale }]}>
          {p.items.map((i) => {
            const hot = wordColor(i.mark) === "statusDanger";
            return (
              <View key={i.label} style={s.stat}>
                <T weight="700" maxFontSizeMultiplier={MOST} numberOfLines={1} color={i.value === 0 || i.value === null ? "textTertiary" : hot ? "statusDanger" : "textPrimary"} style={s.number}>
                  {i.value ?? "–"}
                </T>
                {/* Large text leaves a small tile a letter short of "Nodes online": a little smaller beats cut. */}
                <T {...WORDS} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} color="textTertiary">
                  {i.label}
                </T>
              </View>
            );
          })}
        </View>
      );
    case "heading":
      return (
        <View style={[s.line, { height: 24 * scale }]}>
          <T {...WORDS} weight="600" color="textSecondary" numberOfLines={1} style={s.fill}>
            {p.text}
          </T>
          {!!p.aside && (
            <T {...WORDS} color="textTertiary">
              {p.aside}
            </T>
          )}
        </View>
      );
    case "row":
      return (
        <View style={[s.line, { height: 22.5 * scale }]}>
          <SignOf mark={p.mark} />
          <T maxFontSizeMultiplier={MOST} numberOfLines={1} style={[s.fill, s.words]}>
            {p.title}
          </T>
          {size !== "small" && (
            <T {...WORDS} color={wordColor(p.mark)} numberOfLines={1}>
              {p.end}
            </T>
          )}
        </View>
      );
    case "bar": {
      const share = `${Math.min(100, Math.max(0, p.bar.percent ?? 0))}%` as const;
      const track = (
        <View style={[s.track, size !== "small" && s.fill, { backgroundColor: theme.surface3 }]}>
          <View style={[s.filled, { width: share, backgroundColor: p.bar.high ? theme.accentAmber : theme.accentBlue }]} />
        </View>
      );
      if (size === "small")
        return (
          <View style={s.bar}>
            <T weight="700" maxFontSizeMultiplier={MOST} numberOfLines={1} style={s.number}>
              {p.bar.text}
            </T>
            {track}
          </View>
        );
      return (
        <View style={[s.line, { height: 22.5 * scale }]}>
          <T {...WORDS} color="textTertiary" numberOfLines={1} style={{ minWidth: 60 * scale }}>
            {p.bar.label}
          </T>
          {track}
          <T {...WORDS} color="textSecondary" numberOfLines={1}>
            {p.bar.text}
          </T>
        </View>
      );
    }
    case "text":
      return (
        <T maxFontSizeMultiplier={MOST} numberOfLines={p.lines} color={p.failed ? "textSecondary" : "textPrimary"} style={s.words}>
          {p.text}
        </T>
      );
    case "loading":
      return (
        <T {...WORDS} color="textTertiary">
          Loading…
        </T>
      );
  }
}

export function Parts({ parts, size }: { parts: readonly TilePart[]; size: PinSize }) {
  return (
    <>
      {parts.map((p, i) => (
        <View key={i} style={i > 0 && parts[i - 1]!.type === "stats" && s.gap}>
          <Part part={p} size={size} />
        </View>
      ))}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  title: { lineHeight: 22, flexShrink: 1 },
  number: { fontSize: 22, lineHeight: 26, fontVariant: ["tabular-nums"] },
  stats: { flexDirection: "row", flexWrap: "wrap", columnGap: 24, rowGap: 100, overflow: "hidden" },
  stat: { maxWidth: "100%" },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
  words: { fontSize: 15, lineHeight: 22 },
  bar: { gap: 7 },
  track: { height: 6, borderRadius: 3, overflow: "hidden" },
  filled: { height: 6, borderRadius: 3 },
  gap: { marginTop: 8 },
});
