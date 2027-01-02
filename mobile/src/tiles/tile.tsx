/** One tile's ground and what is on it, by what the pin names. No part of it can be pressed on its own. */
import { tileParts, TILE_LINE, TILE_ROOM, type DescribedWidget, type Glance } from "@axe-os/client-core";
import type { Pin } from "@axe-os/api-types";
import { kindIcons } from "@axe-os/tokens";
import { memo, useEffect, useMemo } from "react";
import { StyleSheet, View, type ViewProps } from "react-native";
import { builtIn, useNow, type PinName } from "../hooks";
import { useWidgetData } from "../item/widget";
import { useTheme } from "../theme";
import { Glyph } from "../ui/glyphs";
import { GlanceTile } from "./glance";
import { EDGE, PAD } from "./layout";
import { Parts, sayParts, Title, useTileScale, WORDS } from "./parts";
import { OverviewTile } from "./overviews";
import { PulseTile } from "./pulse";
import { T } from "../ui/text";

/** Live times in a tile are in minutes. */
const TICK = 30_000;

function BlocksTile({ entry, pin, inSight, label }: { entry: DescribedWidget; pin: Pin; inSight: boolean; label: (words: string) => void }) {
  const data = useWidgetData(entry, entry.defaults, inSight);
  const tick = entry.tick(data);
  const beat = useNow(inSight && tick !== null ? Math.max(tick, TICK) : null);
  const now = useMemo(() => Math.max(beat, Date.now()), [beat, data]);
  const large = useTileScale() > 1.3;
  const room = TILE_ROOM[pin.size] + (large && (pin.size === "wide" || pin.size === "2x1") ? TILE_LINE.text : 0);
  const parts = useMemo(() => tileParts(entry.describe(data, entry.defaults, now), pin.size, room), [entry, data, now, pin.size, room]);
  const words = sayParts(parts);
  useEffect(() => label(words), [label, words]);
  return (
    <>
      <Title text={entry.short ?? entry.title} />
      <Parts parts={parts} size={pin.size} />
    </>
  );
}

/** What has no content for a tile: a doc, a bot's widget without a glance, an overview this app does not draw. */
function NameTile({ pin, name, label }: { pin: Pin; name: PinName; label: (words: string) => void }) {
  const words = name.gone ? "No longer on this server" : "";
  useEffect(() => label(words), [label, words]);
  const icon = builtIn(pin.item)?.icon ?? (pin.item.startsWith("doc:") ? kindIcons.doc : kindIcons.widget);
  return (
    <>
      <Title text={name.title} />
      {name.gone ? (
        <T {...WORDS} color="textTertiary" numberOfLines={2}>
          {pin.size === "small" ? "No longer there" : words}
        </T>
      ) : (
        <View style={s.icon}>
          <Glyph icon={icon} size={24} color="textSecondary" />
        </View>
      )}
    </>
  );
}

export const Tile = memo(function Tile({ pin, name, glance = null, width, height, inSight, moving, label = nothing, lifted = false }: { pin: Pin; name: PinName; glance?: Glance | null; width: number; height: number; inSight: boolean; moving: boolean; label?: (words: string) => void; lifted?: boolean }) {
  const theme = useTheme();
  const entry = builtIn(pin.item);
  const side = pin.size === "small" ? 14 : EDGE + 1;
  const named = <NameTile pin={pin} name={name} label={label} />;
  const ground: ViewProps["style"] = [s.tile, { width, height, paddingHorizontal: side, backgroundColor: theme.surface2 }, lifted && s.lifted];
  return (
    <View style={ground}>
      {entry?.id === "axe.pulse" ? (
        <PulseTile size={pin.size} width={width} inSight={inSight} moving={moving} label={label} />
      ) : entry?.id === "axe.goals" || entry?.id === "axe.attention" || entry?.id === "axe.cost" ? (
        <OverviewTile id={entry.id} size={pin.size} inSight={inSight} label={label} />
      ) : entry && !entry.custom ? (
        <BlocksTile entry={entry} pin={pin} inSight={inSight} label={label} />
      ) : glance && !name.gone ? (
        <GlanceTile glance={glance} title={name.title} size={pin.size} width={width - 2 * side} inSight={inSight} label={label} none={named} />
      ) : (
        named
      )}
    </View>
  );
});
const nothing = () => {};

const s = StyleSheet.create({
  tile: { borderRadius: 22, paddingVertical: PAD, overflow: "hidden" },
  lifted: { overflow: "visible", boxShadow: "0 12px 30px rgba(0, 0, 0, 0.35)" },
  icon: { paddingTop: 8 },
});
