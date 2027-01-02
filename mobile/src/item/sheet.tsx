/** What every opened item shares: the header, its menu, the rows under it, and the states before there is anything to show. */
import { isPinned } from "@axe-os/client-core";
import { actionIcons, controlHeight, headerIcons, radius, type Icon } from "@axe-os/tokens";
import type { TouchScope, ViewStatus } from "@axe-os/data-hub";
import * as Clipboard from "expo-clipboard";
import { createContext, useContext, useEffect, useState, type ReactElement, type ReactNode, type Ref } from "react";
import { BackHandler, FlatList, Platform, Pressable, StyleSheet, View, type FlatListProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePins, useSession } from "../hooks";
import { inboxActions } from "../inbox-actions";
import { copyOf, type InboxItemRef, type Item } from "../links";
import { NEW_SIZE, pinOf } from "../pins";
import { session } from "../session";
import { GUTTER, useTheme, type Theme } from "../theme";
import { chevronIcon, Dot, Glyph, mailIcon, pinIcon } from "../ui/glyphs";
import { ConnNote, Soft, SyncLine } from "../ui/parts";
import { MONO, T } from "../ui/text";

export type Sheet = {
  /** The item on top; what lies under it keeps its place and asks for nothing. */
  shown: boolean;
  /** To the item before; absent for the first. */
  back?: () => void;
  close: () => void;
  /** Over the whole screen, not in a sheet. */
  full?: boolean;
  /** Inbox group this sheet was opened from (offers Unread and Archive in the header). */
  inbox?: InboxItemRef;
};
export const SheetContext = createContext<Sheet>({ shown: true, close: () => {} });
/** Makes the sheet higher by this much, as far as it goes, and says how high it is then. Absent where nothing can grow. */
export const Grow = createContext<((by: number) => number) | undefined>(undefined);
export const useSheet = () => useContext(SheetContext);

function IconButton({ icon, label, onPress, expanded, testID }: { icon: Icon; label: string; onPress: () => void; expanded?: boolean; testID?: string }) {
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded }} onPress={onPress} style={({ pressed }) => [s.icon, pressed && s.pressed]}>
      <Glyph icon={icon} size={19} color="textSecondary" />
    </Pressable>
  );
}

export type MenuItem = { label: string; icon: Icon; danger?: boolean; disabled?: boolean; onPress: () => void };

/** Pins what is open to the home screen, or takes it off; without a list on the server there is nothing to say. */
function usePinItem(item: Item | undefined, say: (words: string, failed: boolean) => void): MenuItem[] {
  const ref = item ? pinOf(item) : null;
  const { pins } = usePins(ref !== null);
  if (!ref || !pins) return [];
  const on = isPinned(pins, ref);
  const press = () => void session.pins.change(on ? { do: "remove", item: ref } : { do: "add", item: ref, size: NEW_SIZE }).then((why) => say(why || (on ? "Unpinned" : "Pinned to home"), !!why));
  return [{ label: on ? "Unpin" : "Pin to home", icon: on ? headerIcons.close : pinIcon, onPress: press }];
}

export function Top({ item, icon, title, subtitle, failed = false, state, menu = [], low = false }: { item?: Item; icon?: ReactNode; title: string; subtitle?: string; /** `subtitle` says what went wrong. */ failed?: boolean; state?: { label: string; color: keyof Theme }; menu?: MenuItem[]; /** One line, for a phone that is turned: only Close is left. */ low?: boolean }) {
  const theme = useTheme();
  const { back, close, full, inbox } = useSheet();
  const { conn } = useSession();
  const [open, setOpen] = useState(false);
  /** What a menu item did, for a moment; what it could not do stays until the next. */
  const [said, setSaid] = useState<{ words: string; failed: boolean } | null>(null);
  // Android's Back closes the menu first.
  useEffect(() => {
    if (!open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [open]);
  const copy = item && copyOf(item);
  const pin = usePinItem(item, (words, failed) => setSaid({ words, failed }));
  useEffect(() => {
    if (!said || said.failed) return;
    const t = setTimeout(() => setSaid(null), 1500);
    return () => clearTimeout(t);
  }, [said]);
  const items: MenuItem[] = [...pin, ...menu, ...(copy ? [{ label: copy.label, icon: actionIcons.copy, onPress: () => void Clipboard.setStringAsync(copy.text).then(() => setSaid({ words: "Copied", failed: false })) }] : [])];
  const line = said ?? (subtitle ? { words: subtitle, failed } : null);
  return (
    <View style={s.over}>
      <View style={[s.top, full && s.topFull, low && s.topLow]}>
        {back && (
          <View style={s.back}>
            <IconButton icon={headerIcons.back} label="Back" testID="sheet-back" onPress={back} />
          </View>
        )}
        {icon && !full && <View style={s.lead}>{icon}</View>}
        <View style={[s.titles, low && s.titlesLow]}>
          <View style={s.titleLine}>
            <T weight={state ? "400" : full ? "700" : "600"} color={state ? "textSecondary" : "textPrimary"} numberOfLines={low ? 1 : 2} maxFontSizeMultiplier={full ? 1.4 : 2} accessibilityRole="header" style={[s.shrink, full && !state && !low && s.large]}>
              {title}
            </T>
            {state && (
              <View style={s.state}>
                <Dot color={state.color} size={8} />
                <T color={state.color} maxFontSizeMultiplier={2}>{state.label}</T>
              </View>
            )}
          </View>
          {line && (
            <T size={full ? "sub" : "small"} color={line.failed ? "statusDanger" : "textTertiary"} numberOfLines={line.failed ? 4 : 2} maxFontSizeMultiplier={2} accessibilityRole={line.failed ? "alert" : undefined} accessibilityLiveRegion={said ? "polite" : "none"}>
              {line.words}
            </T>
          )}
          <SyncLine align="left" />
        </View>
        {inbox && !low && (
          <>
            <IconButton
              testID="inbox-header-unread"
              icon={mailIcon}
              label="Mark as unread"
              onPress={() => {
                void inboxActions.markUnread(inbox.group);
                close();
              }}
            />
            <IconButton
              testID="inbox-header-archive"
              icon={actionIcons.archive}
              label="Archive"
              onPress={() => {
                void inboxActions.archive(inbox.group, inbox.title, inbox.upto);
                close();
              }}
            />
          </>
        )}
        {items.length > 0 && !low && <IconButton icon={headerIcons.more} label="More" expanded={open} onPress={() => setOpen(!open)} />}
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
                accessibilityState={{ disabled: !!m.disabled }}
                disabled={m.disabled}
                onPress={() => {
                  setOpen(false);
                  m.onPress();
                }}
                style={({ pressed }) => [s.menuItem, pressed && s.pressed]}
              >
                <Glyph icon={m.icon} size={19} color={m.disabled ? "textTertiary" : m.danger ? "statusDanger" : "textSecondary"} />
                <T color={m.disabled ? "textTertiary" : m.danger ? "statusDanger" : "textPrimary"}>{m.label}</T>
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

export function Loading({ label, bare = false, slow: known = false }: { label: string; /** Among rows, which have the margin. */ bare?: boolean; /** It has said so before. */ slow?: boolean }) {
  const { conn, sync } = useSession();
  const [slow, setSlow] = useState(known);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(t);
  }, []);
  if (conn.status === "offline" || sync.phase === "offline") {
    return (
      <T color="textSecondary" testID="not-saved" style={bare ? s.bare : s.word}>
        Not saved on this device
      </T>
    );
  }
  if (!slow) return null;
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

function Missing({ view, loading, failed, spec }: { view: { status: ViewStatus; error: string | null; refused?: boolean } | null; loading: string; failed: string; spec: TouchScope }) {
  const { conn, sync } = useSession();
  const offline = conn.status === "offline" || sync.phase === "offline";
  if (!view || view.status === "idle" || view.status === "loading") return <Loading label={loading} />;
  if (offline && !view.refused) {
    return (
      <T color="textSecondary" testID="not-saved" style={s.word}>
        Not saved on this device
      </T>
    );
  }
  return <Problem text={`${failed}: ${view.error ?? "Not found"}`} onRetry={() => session.hub.touch(spec, { force: true })} />;
}

/** What to show in place of an item whose main view has nothing yet; null once it has. */
export function missingOf(view: { status: ViewStatus; error: string | null; refused?: boolean } | null, has: boolean, loading: string, failed: string, spec: TouchScope): ReactElement | null {
  if (has) return null;
  return <Missing view={view} loading={loading} failed={failed} spec={spec} />;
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
  topFull: { paddingTop: 10 },
  topLow: { paddingTop: 0, paddingBottom: 0 },
  titlesLow: { flexDirection: "row", alignItems: "baseline", gap: 10 },
  large: { fontSize: 22, lineHeight: 28 },
  icon: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  // The chevron, not its touch area, stands on the edge of the text.
  back: { marginLeft: -13 },
  lead: { minWidth: 28, paddingRight: 6, alignItems: "flex-start" },
  titles: { flex: 1 },
  titleLine: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 10 },
  state: { flexDirection: "row", alignItems: "center", gap: 7 },
  away: { position: "absolute", top: 0, left: 0, right: 0, height: 4000 },
  menu: { position: "absolute", top: 66, right: 16, minWidth: 200, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, paddingVertical: 6, boxShadow: "0 8px 30px rgba(0, 0, 0, 0.25)" },
  menuItem: { minHeight: controlHeight.touch, flexDirection: "row", alignItems: "center", gap: 14, paddingLeft: 18, paddingRight: 24 },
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
