/** What a tile is drawn with: its title, and the parts of a widget's blocks that fit its size. */
import { TILE_LINE, type TilePart } from "@axe-os/client-core";
import type { PinSize } from "@axe-os/api-types";
import { Fragment } from "react";
import { StyleSheet, View } from "react-native";
import { SignOf, wordColor } from "../item/blocks";
import { useTheme } from "../theme";
import { useScale } from "../ui/glyphs";
import { MONO, T } from "../ui/text";
import { Age, Picture, Trend } from "./glance";
import { MOST } from "./layout";

export const useTileScale = () => useScale(MOST);

/** A tile's quiet words. */
export const WORDS = { size: "sub", maxFontSizeMultiplier: MOST } as const;

export const Title = ({ text }: { text: string }) => (
  <T {...WORDS} weight="500" color="textSecondary" numberOfLines={1} style={s.title}>
    {text}
  </T>
);

/** The words of the parts, for a screen reader; a picture's are for the `theme` it is drawn in. */
export const sayParts = (parts: readonly TilePart[], theme: "light" | "dark" = "dark"): string =>
  parts
    .filter((p) => p.type !== "trend")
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
                : p.type === "log"
                  ? p.lines.join(", ")
                  : p.type === "picture"
                    ? p.picture[theme].alt
                    : "Loading…",
    )
    .join(". ");

/** What only a bot-made widget's tile needs: how old it is, under what a small one shows, and what draws its picture. */
type Glanced = { age?: string; width?: number; inSight?: boolean; onBad?: (sha256: string) => void };

function Part({ part: p, size, age, width = 0, inSight = false, onBad = () => {} }: { part: TilePart; size: PinSize } & Glanced) {
  const theme = useTheme();
  const scale = useTileScale();
  switch (p.type) {
    case "stats":
      return (
        // Numbers whose words do not fit whole go to a second line, which is not seen.
        <View style={[s.stats, { height: (TILE_LINE.stats + 1) * scale }]}>
          {p.items.map((i, n) => {
            const hot = wordColor(i.mark) === "statusDanger";
            return (
              <View key={n} style={[s.stat, p.lead && n === 0 && s.lead]}>
                <T weight="700" maxFontSizeMultiplier={MOST} numberOfLines={1} color={i.value === 0 || i.value === null ? "textTertiary" : hot ? "statusDanger" : "textPrimary"} style={[s.number, p.lead && n > 0 && s.lesser]}>
                  {i.value ?? "–"}
                </T>
                {/* Large text leaves a small tile a letter short of "Nodes online": a little smaller beats cut. */}
                <T {...WORDS} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} color={age ? "accentAmber" : "textTertiary"}>
                  {age || i.label}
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
            {age ? <Age age={age} /> : track}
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
    case "text": {
      const words = (
        <T maxFontSizeMultiplier={MOST} numberOfLines={age ? 1 : p.lines} color={p.failed ? "textSecondary" : "textPrimary"} style={[s.words, !!p.mark && s.fill]}>
          {p.text}
        </T>
      );
      if (!p.mark) return words;
      return (
        <View style={s.noted}>
          <View style={[s.sign, { height: 22 * scale }]}>
            <SignOf mark={p.mark} />
          </View>
          {words}
        </View>
      );
    }
    case "log":
      return (
        <>
          {(age ? p.lines.slice(-1) : p.lines).map((line, i) => (
            <T key={i} maxFontSizeMultiplier={MOST} numberOfLines={1} color="textSecondary" style={s.log}>
              {line}
            </T>
          ))}
        </>
      );
    case "trend":
      return <Trend values={p.values} width={width} height={p.height * scale} />;
    case "picture":
      return <Picture picture={p.picture} width={width} height={p.height * scale} inSight={inSight} onBad={onBad} />;
    case "loading":
      return (
        <T {...WORDS} color="textTertiary">
          Loading…
        </T>
      );
  }
}

export function Parts({ parts, size, ...glanced }: { parts: readonly TilePart[]; size: PinSize } & Glanced) {
  const { age } = glanced;
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          <View style={i > 0 && (parts[i - 1]!.type === "stats" || p.type === "picture") && s.gap}>
            <Part part={p} size={size} {...glanced} />
          </View>
          {!!age && p.type !== "stats" && p.type !== "bar" && <Age age={age} />}
        </Fragment>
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
  lead: { flexGrow: 1 },
  lesser: { fontSize: 17 },
  noted: { flexDirection: "row", gap: 8 },
  sign: { justifyContent: "center" },
  log: { fontFamily: MONO, fontSize: 12, lineHeight: 18 },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
  words: { fontSize: 15, lineHeight: 22 },
  bar: { gap: 7 },
  track: { height: 6, borderRadius: 3, overflow: "hidden" },
  filled: { height: 6, borderRadius: 3 },
  gap: { marginTop: 8 },
});
