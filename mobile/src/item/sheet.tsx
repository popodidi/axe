/** What every opened item shares: the header, its menu, the rows under it, and the states before there is anything to show. */
import { controlHeight, headerIcons, radius, type Icon } from "@axe-os/tokens";
import type { TouchScope, ViewStatus } from "@axe-os/data-hub";
import * as Clipboard from "expo-clipboard";
import { createContext, useContext, useEffect, useState, type ReactElement, type ReactNode, type Ref } from "react";
import { FlatList, Platform, Pressable, StyleSheet, View, type FlatListProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession } from "../hooks";
import { copyOf, type Item } from "../links";
import { session } from "../session";
import { GUTTER, useTheme, type Theme } from "../theme";
import { chevronIcon, Dot, Glyph } from "../ui/glyphs";
import { ConnNote, Soft } from "../ui/parts";
import { MONO, T } from "../ui/text";

export type Sheet = {
  /** The item on top; what lies under it keeps its place and asks for nothing. */
  shown: boolean;
  /** To the item before; absent for the first. */
  back?: () => void;
  close: () => void;
};
export const SheetContext = createContext<Sheet>({ shown: true, close: () => {} });
export const useSheet = () => useContext(SheetContext);

function IconButton({ icon, label, onPress, expanded, testID }: { icon: Icon; label: string; onPress: () => void; expanded?: boolean; testID?: string }) {
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded }} onPress={onPress} style={({ pressed }) => [s.icon, pressed && s.pressed]}>
      <Glyph icon={icon} size={19} color="textSecondary" />
    </Pressable>
  );
}

export type MenuItem = { label: string; onPress: () => void };

export function Top({ item, icon, title, subtitle, state, menu = [] }: { item: Item; icon: ReactNode; title: string; subtitle?: string; state?: { label: string; color: keyof Theme }; menu?: MenuItem[] }) {
  const theme = useTheme();
  const { back, close } = useSheet();
  const { conn } = useSession();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = copyOf(item);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const items: MenuItem[] = [...menu, ...(copy ? [{ label: copy.label, onPress: () => void Clipboard.setStringAsync(copy.text).then(() => setCopied(true)) }] : [])];
  return (
    <View style={s.over}>
      <View style={s.top}>
        {back && (
          <View style={s.back}>
            <IconButton icon={headerIcons.back} label="Back" testID="sheet-back" onPress={back} />
          </View>
        )}
        <View style={s.lead}>{icon}</View>
        <View style={s.titles}>
          <View style={s.titleLine}>
            <T weight={state ? "400" : "600"} color={state ? "textSecondary" : "textPrimary"} numberOfLines={2} accessibilityRole="header" style={s.shrink}>
              {title}
            </T>
            {state && (
              <View style={s.state}>
                <Dot color={state.color} size={8} />
                <T color={state.color}>{state.label}</T>
              </View>
            )}
          </View>
          {!!(copied || subtitle) && (
            <T size="small" color="textTertiary" numberOfLines={2} accessibilityLiveRegion={copied ? "polite" : "none"}>
              {copied ? "Copied" : subtitle}
            </T>
          )}
        </View>
        {items.length > 0 && <IconButton icon={headerIcons.more} label="More" expanded={open} onPress={() => setOpen(!open)} />}
        <IconButton icon={headerIcons.close} label="Close" onPress={close} />
      </View>
      <ConnNote conn={conn} onRetry={session.retry} />
      {open && (
        <>
          <Pressable accessibilityLabel="Close menu" onPress={() => setOpen(false)} style={s.away} />
          <View accessibilityRole="menu" style={[s.menu, { backgroundColor: theme.surfaceOverlay, borderColor: theme.borderColor }]}>
            {items.map((m) => (
              <Pressable
                key={m.label}
                accessibilityRole="menuitem"
                onPress={() => {
                  setOpen(false);
                  m.onPress();
                }}
                style={({ pressed }) => [s.menuItem, pressed && s.pressed]}
              >
                <T>{m.label}</T>
              </Pressable>
            ))}
          </View>
        </>
      )}
    </View>
  );
}

/** One row of an item, made when it comes into sight. */
export type Row = { key: string; el: () => ReactElement };

export function Rows({ rows, ref, ...rest }: { rows: Row[]; ref?: Ref<FlatList<Row>> } & Partial<FlatListProps<Row>>) {
  const { bottom } = useSafeAreaInsets();
  return (
    <FlatList
      ref={ref}
      data={rows}
      keyExtractor={(r) => r.key}
      renderItem={({ item }) => item.el()}
      style={s.fill}
      nestedScrollEnabled
      initialNumToRender={12}
      {...rest}
      contentContainerStyle={[s.rows, { paddingBottom: Math.max(bottom, 16) }]}
    />
  );
}

/** Below the rows, for what stays in reach. */
export function Foot({ children }: { children: ReactNode }) {
  const { bottom } = useSafeAreaInsets();
  return <View style={[s.foot, { paddingBottom: Math.max(bottom, 16) }]}>{children}</View>;
}

/** An answer usually takes less than this: no word that flashes up and goes. */
const SLOW_MS = 300;

export function Loading({ label, bare = false }: { label: string; /** Among rows, which have the margin. */ bare?: boolean }) {
  const { conn } = useSession();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(t);
  }, []);
  // Offline nothing is on its way; the line in the header says so.
  if (!slow || conn.status === "offline") return null;
  return (
    <T color="textTertiary" accessibilityLiveRegion="polite" style={bare ? s.bare : s.word}>
      {label}
    </T>
  );
}

export function Problem({ text, label = "Retry", onRetry, bare = false }: { text: string; label?: string; onRetry?: () => void; bare?: boolean }) {
  const { conn } = useSession();
  return (
    <View style={bare ? [s.problem, s.bare] : s.problem}>
      <T color="textSecondary" accessibilityRole="alert">
        {text}
      </T>
      {/* Offline the header's line has it, for the connection and all that waits for it. */}
      {onRetry && conn.status !== "offline" && <Soft label={label} onPress={onRetry} />}
    </View>
  );
}

/** What to show in place of an item whose main view has nothing yet; null once it has. */
export function missingOf(view: { status: ViewStatus; error: string | null } | null, has: boolean, loading: string, failed: string, spec: TouchScope): ReactElement | null {
  if (has) return null;
  if (!view || view.status === "idle" || view.status === "loading") return <Loading label={loading} />;
  return <Problem text={`${failed}: ${view.error ?? "Not found"}`} onRetry={() => session.hub.touch(spec, { force: true })} />;
}

export function Fact({ name, value }: { name: string; value: string }) {
  return (
    <View style={s.fact} accessible accessibilityLabel={`${name}: ${value}`}>
      <T color="textTertiary">{name}</T>
      <T style={s.value}>{value}</T>
    </View>
  );
}

/** Text of a program: shown up to a length a phone can lay out. */
const LONG = 20_000;
export function Output({ text, label }: { text: string; label?: string }) {
  const theme = useTheme();
  const cut = text.length > LONG;
  return (
    <View accessibilityLabel={label} style={[s.output, { backgroundColor: theme.codeBg }]}>
      <T size="sub" selectable style={{ fontFamily: MONO }}>
        {cut ? text.slice(0, LONG) : text}
      </T>
      {cut && (
        <T size="small" color="textTertiary">
          The first {LONG.toLocaleString()} of {text.length.toLocaleString()} characters.
        </T>
      )}
    </View>
  );
}

/** A line that opens. */
export function Fold({ lead, label, end, strong = false, failed = false, onToggle, children }: { lead?: ReactNode; label: ReactNode; end?: ReactNode; strong?: boolean; failed?: boolean; onToggle?: () => void; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => {
          onToggle?.();
          setOpen(!open);
        }}
        style={({ pressed }) => [s.fold, pressed && s.pressed]}
      >
        {lead && <View style={s.foldLead}>{lead}</View>}
        <T numberOfLines={open ? undefined : 2} weight={strong ? "600" : "400"} color={strong ? "textPrimary" : "textSecondary"} style={s.fill}>
          {label}
        </T>
        {typeof end === "string" ? (
          <T size="small" color={failed ? "statusDanger" : "textTertiary"} style={s.num}>
            {end}
          </T>
        ) : (
          end
        )}
        <Glyph icon={chevronIcon} size={12} rotate={open ? "90deg" : "0deg"} />
      </Pressable>
      {open && <View style={s.opened}>{children()}</View>}
    </View>
  );
}

/** What the sheet shows while no system grabber does. */
export function Grabber() {
  const theme = useTheme();
  return Platform.OS === "android" ? <View style={[s.grabber, { backgroundColor: theme.textTertiary }]} /> : null;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  over: { zIndex: 1 },
  top: { flexDirection: "row", alignItems: "center", paddingLeft: GUTTER, paddingRight: 8, paddingTop: 20, paddingBottom: 8, gap: 4 },
  icon: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  // The chevron, not its touch area, stands on the edge of the text.
  back: { marginLeft: -13 },
  lead: { minWidth: 28, alignItems: "flex-start" },
  titles: { flex: 1 },
  titleLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 10 },
  state: { flexDirection: "row", alignItems: "center", gap: 7 },
  away: { position: "absolute", top: 0, left: 0, right: 0, height: 4000 },
  menu: { position: "absolute", top: 66, right: 16, minWidth: 200, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 6, boxShadow: "0 8px 30px rgba(0, 0, 0, 0.25)" },
  menuItem: { minHeight: controlHeight.touch, justifyContent: "center", paddingHorizontal: 18 },
  rows: { paddingHorizontal: GUTTER, paddingTop: 8, gap: 10 },
  foot: { paddingHorizontal: 16, paddingTop: 10, gap: 10 },
  word: { paddingHorizontal: GUTTER, paddingVertical: 12 },
  problem: { paddingHorizontal: GUTTER, paddingVertical: 12, gap: 16 },
  bare: { paddingHorizontal: 0, paddingVertical: 12 },
  fact: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: 20 },
  value: { flexShrink: 1, textAlign: "right", marginLeft: "auto" },
  output: { borderRadius: radius.md, padding: 14, gap: 10 },
  fold: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: controlHeight.touch },
  foldLead: { width: 26, alignItems: "flex-start" },
  opened: { gap: 10, paddingBottom: 6 },
  num: { fontVariant: ["tabular-nums"] },
  grabber: { position: "absolute", top: 8, alignSelf: "center", width: 36, height: 5, borderRadius: 3, opacity: 0.6, zIndex: 2 },
});
