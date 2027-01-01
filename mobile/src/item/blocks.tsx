/**
 * How the phone draws each block a described widget is made of
 * (client-core's blocks.ts). `BLOCKS` names every type, so a new one without a
 * component here does not compile. A block gives rows, not one view: a long
 * list makes only the rows near the screen.
 */
import { same, taskTone, type Action, type Bar, type Block, type BlockOf, type BlockType, type Card, type Filter, type Mark as Sign, type Row as Item, type Tone, type Values } from "@axe-os/client-core";
import { actionIcons, controlHeight, headerIcons, radius, stateIcons, type Icon } from "@axe-os/tokens";
import { Fragment, memo, useState, type ReactElement } from "react";
import { Platform, Pressable, StyleSheet, TextInput, View, type GestureResponderEvent } from "react-native";
import { useTheme, type Theme } from "../theme";
import { chevronIcon, Dot, Glyph, Mark, useScale } from "../ui/glyphs";
import { Menu, usePick } from "../ui/menu";
import { Soft, Tabs } from "../ui/parts";
import { T } from "../ui/text";
import { Loading, Output, Problem, type Row } from "./sheet";
import { TONES } from "./task";

/** What the blocks need of the widget around them. Both calls are stable, so a row that did not change is not drawn again. */
export type BlockContext = {
  /** Typed words as they are in the box, ahead of the blocks. */
  typed: Values;
  act: (action: Action) => void;
  type: (key: string, text: string) => void;
};

const COLORS: Record<Tone, keyof Theme> = { ok: "accentTeal", warn: "accentAmber", failed: "statusDanger", idle: "textTertiary" };
const colorOf = (mark: Sign): keyof Theme => ("task" in mark ? TONES[taskTone(mark.task)] : COLORS[mark.tone]);
/** A state in words is coloured only where it asks for a look. */
export const wordColor = (mark: Sign): keyof Theme => {
  const color = colorOf(mark);
  return color === "statusDanger" || color === "accentAmber" ? color : "textTertiary";
};

export function SignOf({ mark }: { mark: Sign }) {
  if ("task" in mark) {
    const icon = (stateIcons as Record<string, Icon>)[mark.task];
    return icon ? <Glyph icon={icon} size={17} color={colorOf(mark)} /> : null;
  }
  return mark.live ? <Mark working size={17} color="textPrimary" /> : <Dot color={colorOf(mark)} />;
}

const joined = (all: (string | undefined)[]) => all.filter(Boolean).join(" · ");

function Stats({ block }: { block: BlockOf<"stats"> }) {
  return (
    <View style={s.stats} accessibilityLabel={block.label}>
      {block.items.map((i) => (
        <View key={i.label} accessible accessibilityLabel={`${i.label}: ${i.value ?? "not known yet"}`}>
          <T weight="700" color={i.value === 0 || i.value === null ? "textTertiary" : colorOf(i.mark) === "statusDanger" ? "statusDanger" : "textPrimary"} style={s.number}>
            {i.value ?? "–"}
          </T>
          <T size="sub" color="textTertiary">
            {i.label}
          </T>
        </View>
      ))}
    </View>
  );
}

function Option({ label, picked, onPress }: { label: string; picked: boolean; onPress: () => void }) {
  const pick = usePick();
  return (
    <Pressable accessibilityRole="menuitem" accessibilityLabel={label} accessibilityState={{ selected: picked }} onPress={() => pick(onPress)} style={({ pressed }) => [s.option, pressed && s.pressed]}>
      <T weight={picked ? "600" : "400"} style={s.fill}>
        {label}
      </T>
      {picked && <Glyph icon={actionIcons.check} color="textPrimary" />}
    </Pressable>
  );
}

/** Where on the screen a touch was: on iOS `pageY` counts from the top of the sheet. A screen reader's press has no place. */
function touchY({ nativeEvent: e }: GestureResponderEvent): number {
  const y = Platform.OS === "ios" ? (e as { screenY?: number }).screenY : e.pageY;
  return y ?? 200;
}

function Choose({ filter: f, ctx }: { filter: Exclude<Filter, { kind: "search" }>; ctx: BlockContext }) {
  const [at, setAt] = useState<number | null>(null);
  const label = f.options.find((o) => o.value === f.value)?.label ?? f.label;
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={`${f.label}: ${label}`} accessibilityState={{ expanded: at !== null }} onPress={(e) => setAt(touchY(e) + 20)} style={({ pressed }) => [s.choose, pressed && s.pressed]}>
        <T size="sub" color="textSecondary" numberOfLines={1} style={s.shrink}>
          {label}
        </T>
        <Glyph icon={actionIcons.chevronDown} size={13} />
      </Pressable>
      {at !== null && (
        <Menu label={f.label} at={at} side="left" onClose={() => setAt(null)}>
          {f.options.map((o) => (
            <Option key={o.value} label={o.label} picked={o.value === f.value} onPress={() => ctx.act({ set: { [f.key]: o.value } })} />
          ))}
        </Menu>
      )}
    </>
  );
}

function Filters({ block, ctx }: { block: BlockOf<"filters">; ctx: BlockContext }) {
  const theme = useTheme();
  const [asked, setAsked] = useState(false);
  const choices = block.items.filter((f) => f.kind !== "search");
  const pills = choices.filter((f) => f.kind === "pills");
  const selects = choices.filter((f) => f.kind === "select");
  const search = block.items.find((f) => f.kind === "search");
  const words = String((search && ctx.typed[search.key]) ?? "");
  const open = asked || words !== "";
  return (
    <View>
      <View style={s.pills}>
        <View style={s.fill}>
          {pills.map((f) => (
            <Tabs key={f.key} tabs={f.options.map((o) => ({ id: o.value, label: o.label }))} value={f.value} onChange={(value) => ctx.act({ set: { [f.key]: value } })} />
          ))}
        </View>
        {search && !open && (
          <Pressable accessibilityRole="button" accessibilityLabel={search.label} onPress={() => setAsked(true)} style={({ pressed }) => [s.icon, pressed && s.pressed]}>
            <Glyph icon={actionIcons.search} size={19} color="textSecondary" />
          </Pressable>
        )}
      </View>
      {search && open && (
        <View style={[s.search, { backgroundColor: theme.surface3 }]}>
          <TextInput
            autoFocus={asked}
            accessibilityLabel={search.label}
            placeholder={search.placeholder}
            placeholderTextColor={theme.textTertiary}
            selectionColor={theme.accentBlue}
            value={words}
            onChangeText={(text) => ctx.type(search.key, text)}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            maxFontSizeMultiplier={2}
            style={[s.input, { color: theme.textPrimary }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close the search"
            onPress={() => {
              setAsked(false);
              ctx.act({ set: { [search.key]: "" } });
            }}
            style={({ pressed }) => [s.icon, pressed && s.pressed]}
          >
            <Glyph icon={headerIcons.close} color="textSecondary" />
          </Pressable>
        </View>
      )}
      {selects.length > 0 && (
        <View style={s.selects}>
          {selects.map((f) => (
            <Choose key={f.key} filter={f} ctx={ctx} />
          ))}
        </View>
      )}
    </View>
  );
}

/** The title (else the name), what is known about it below, and its time at the end; its state there where it has no time. */
function RowWords({ row: r }: { row: Item }) {
  const scale = useScale(3);
  const lead = s.lead.width * Math.min(scale, 1.7);
  const state = (
    <T size="sub" color={wordColor(r.mark)}>
      {r.state}
    </T>
  );
  // At large text sizes the trailing column can leave only a letter or two for the title.
  const stacked = scale > 1.3;
  const facts = [r.id, r.title && r.name, (r.time || stacked) && r.state && state, r.by, r.where, r.took, stacked && r.time?.text].filter(Boolean);
  return (
    <>
      <View style={[s.lead, { width: lead }]}>
        <SignOf mark={r.mark} />
      </View>
      <View style={s.fill}>
        <T size="row" numberOfLines={r.whole ? undefined : scale > 1.3 ? 3 : 2}>
          {r.title || r.name}
        </T>
        {facts.length > 0 && (
          <T size="sub" color="textTertiary" style={s.numbers}>
            {facts.map((f, i) => (
              <Fragment key={i}>
                {i > 0 && " · "}
                {f}
              </Fragment>
            ))}
          </T>
        )}
        {!!r.detail && (
          <T size="sub" color="textSecondary" numberOfLines={r.whole ? undefined : 2}>
            {r.detail}
          </T>
        )}
      </View>
      {stacked ? null : r.time ? (
        <T size="sub" color="textTertiary" style={s.numbers}>
          {r.time.text}
        </T>
      ) : (
        state
      )}
      {r.inside !== undefined && <Glyph icon={chevronIcon} size={12} rotate={r.inside ? "90deg" : "0deg"} />}
    </>
  );
}

const ListRow = memo(
  function ListRow({ row: r, act }: { row: Item; act: BlockContext["act"] }) {
    const { action } = r;
    const says = [r.title, r.id, r.name, r.state, r.by, r.where, r.took, r.time?.text, r.detail].filter(Boolean).join(", ");
    if (!action)
      return (
        <View accessible accessibilityLabel={says} testID={`row-${r.key}`} style={s.row}>
          <RowWords row={r} />
        </View>
      );
    return (
      <Pressable
        testID={`row-${r.key}`}
        accessibilityRole="button"
        accessibilityLabel={says}
        accessibilityState={r.inside === undefined ? undefined : { expanded: r.inside !== null }}
        onPress={() => act(action)}
        style={({ pressed }) => [s.row, pressed && s.pressed]}
      >
        <RowWords row={r} />
      </Pressable>
    );
  },
  (a, b) => a.act === b.act && same(a.row, b.row),
);

const CardView = memo(
  function CardView({ card: c, ctx }: { card: Card; ctx: BlockContext }) {
    return (
      <View style={s.card} testID={`card-${c.key}`}>
        <View style={s.cardHead}>
          <SignOf mark={c.mark} />
          <T size="row" weight="600" style={s.shrink}>
            {c.title}
          </T>
          <T size="sub" color={wordColor(c.mark)}>
            {c.state}
          </T>
          {!!c.note && (
            <T size="sub" color="textTertiary" style={s.end}>
              {c.note}
            </T>
          )}
        </View>
        <Inside blocks={c.blocks} ctx={ctx} />
      </View>
    );
  },
  (a, b) => a.ctx.act === b.ctx.act && same(a.card, b.card),
);

function BarLine({ bar: b }: { bar: Bar }) {
  const theme = useTheme();
  const scale = useScale(3);
  const share = Math.min(100, Math.max(0, b.percent ?? 0));
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={b.about}
      accessibilityValue={{ min: 0, max: 100, now: b.percent === null ? undefined : Math.round(b.percent), text: joined([b.text, b.detail]) }}
      style={s.bar}
    >
      <T size="sub" color="textTertiary" style={{ minWidth: 60 * scale }}>
        {b.label}
      </T>
      <View style={[s.track, { backgroundColor: theme.surface3 }]}>
        <View style={[s.filled, { width: `${share}%`, backgroundColor: b.high ? theme.accentAmber : theme.textSecondary }]} />
      </View>
      <T size="sub" color="textSecondary" style={[s.numbers, s.measure, { minWidth: 150 * Math.min(scale, 1.3) }]}>
        {joined([b.text, b.detail])}
      </T>
    </View>
  );
}

function Heading({ block, nested }: { block: BlockOf<"section">; nested: boolean }) {
  return (
    <View style={[s.heading, nested && s.nested]}>
      <T size={nested ? "sub" : "body"} weight="600" color="textSecondary" accessibilityRole="header" style={s.shrink}>
        {block.title}
      </T>
      {block.aside !== undefined && (
        <T size="sub" color="textTertiary">
          {block.aside}
        </T>
      )}
    </View>
  );
}

function Notice({ block, act }: { block: BlockOf<"notice">; act: BlockContext["act"] }) {
  const { action, kind, text } = block;
  const press = action && (() => act(action.action));
  if (kind === "error") return <Problem text={text} label={action?.label} onRetry={press} bare />;
  if (kind === "partial")
    return (
      <T size="sub" color="textTertiary">
        {text}
      </T>
    );
  return (
    <View style={s.empty}>
      <T color="textSecondary" accessibilityLiveRegion="polite">
        {text}
      </T>
      {action && <Soft label={action.label} onPress={press} />}
    </View>
  );
}

type Draw<T extends BlockType> = (block: BlockOf<T>, ctx: BlockContext, key: string, nested: boolean) => Row[];
const one = (key: string, el: () => ReactElement): Row[] => [{ key, el }];

const BLOCKS: { [T in BlockType]: Draw<T> } = {
  stats: (block, _, key) => one(key, () => <Stats block={block} />),
  filters: (block, ctx, key) => one(key, () => <Filters block={block} ctx={ctx} />),
  list: (block, ctx, key) =>
    block.rows.flatMap((r) => [{ key: `${key}/${r.key}`, el: () => <ListRow row={r} act={ctx.act} /> }, ...(r.inside ? rowsOf(r.inside, ctx, `${key}/${r.key}/in`, true) : [])]),
  cards: (block, ctx, key) => block.items.map((c) => ({ key: `${key}/${c.key}`, el: () => <CardView card={c} ctx={ctx} /> })),
  bars: (block, _, key) =>
    one(key, () => (
      <View style={s.bars}>
        {block.items.map((b) => (
          <BarLine key={b.label} bar={b} />
        ))}
      </View>
    )),
  section: (block, ctx, key, nested) => [{ key, el: () => <Heading block={block} nested={nested} /> }, ...rowsOf(block.blocks, ctx, `${key}/${block.key ?? block.title}`, true)],
  text: (block, _, key) =>
    one(key, () => (
      <T size="sub" color={block.quiet ? "textTertiary" : "textSecondary"}>
        {block.text}
      </T>
    )),
  log: (block, _, key) => one(key, () => <Output label={block.label} text={block.text} />),
  notice: (block, ctx, key) => one(key, () => <Notice block={block} act={ctx.act} />),
  loading: (block, _, key) => one(key, () => <Loading label={block.label} bare />),
};

/** The rows the blocks are drawn as. */
export const rowsOf = (blocks: readonly Block[], ctx: BlockContext, at = "", nested = false): Row[] =>
  blocks.flatMap((b, i) => (BLOCKS[b.type] as Draw<BlockType>)(b, ctx, `${at}${b.type}-${i}`, nested));

/** Blocks inside a card: few, so all at once. */
function Inside({ blocks, ctx }: { blocks: readonly Block[]; ctx: BlockContext }) {
  return (
    <>
      {rowsOf(blocks, ctx, "", true).map((r) => (
        <View key={r.key}>{r.el()}</View>
      ))}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  numbers: { fontVariant: ["tabular-nums"] },
  end: { marginLeft: "auto" },
  stats: { flexDirection: "row", flexWrap: "wrap", columnGap: 26, rowGap: 12 },
  number: { fontSize: 24, lineHeight: 30, fontVariant: ["tabular-nums"] },
  pills: { flexDirection: "row", alignItems: "flex-start" },
  icon: { width: controlHeight.touch, height: controlHeight.touch, alignItems: "center", justifyContent: "center", marginRight: -12 },
  search: { flexDirection: "row", alignItems: "center", borderRadius: radius.lg, paddingLeft: 14, paddingRight: 12, marginVertical: 4 },
  input: { flex: 1, fontSize: 17, minHeight: controlHeight.touch, paddingVertical: 8 },
  selects: { flexDirection: "row", flexWrap: "wrap", columnGap: 22 },
  choose: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: controlHeight.touch, maxWidth: "100%" },
  option: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: controlHeight.touch, paddingHorizontal: 20, paddingVertical: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: controlHeight.touch, paddingVertical: 2 },
  lead: { width: 24, alignItems: "flex-start" },
  card: { gap: 8, paddingBottom: 12 },
  cardHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 10 },
  bars: { gap: 6 },
  bar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12 },
  track: { flex: 1, minWidth: 60, height: 5, borderRadius: 3, overflow: "hidden" },
  filled: { height: 5, borderRadius: 3 },
  measure: { textAlign: "right" },
  heading: { flexDirection: "row", alignItems: "baseline", gap: 10, paddingTop: 14 },
  nested: { paddingTop: 4 },
  empty: { gap: 16, paddingVertical: 12 },
});
