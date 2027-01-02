/** A message's or a doc's Markdown as native text. HTML stays text; links open as `Follow` says. */
import { actionIcons, controlHeight, ICON_VIEW_BOX, radius } from "@axe-os/tokens";
import * as Clipboard from "expo-clipboard";
import { lexer, type Token, type Tokens } from "marked";
import { CALLOUT_LABEL, CALLOUT_MARKER, refWords, type CalloutType } from "@axe-os/client-core";
import { createContext, memo, useContext, useMemo, useState, type ContextType, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { Follow, Hold, leads } from "../links";
import { useTheme, type Theme } from "../theme";
import { Glyph, useScale } from "./glyphs";
import { MONO, T, type TProps } from "./text";

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]);

/** The refs that show as their titles where the text names them. */
export type Known = {
  refs: ReadonlySet<string>;
  title: (ref: string) => string;
  /** Status dot color key for stateful inline refs. */
  dot?: (ref: string) => keyof Theme | null;
  /** Status word for screen readers (e.g. "in progress", "escalated"). */
  status?: (ref: string) => string;
};
const KnownRefs = createContext<Known | null>(null);

/** Its text can be selected; not in a chat, where holding a message opens its actions. */
const Selectable = createContext(true);

/** What a doc shows for a picture that stands by itself; without it a picture is a link, as in a message. */
export const Pictures = createContext<((src: string, alt: string) => ReactNode) | null>(null);

type Env = { theme: Theme; selectable: boolean; follow: (href: string) => void; hold: ContextType<typeof Hold>; known: Known | null };

function useEnv(): Env {
  const theme = useTheme();
  return { theme, selectable: useContext(Selectable), follow: useContext(Follow), hold: useContext(Hold), known: useContext(KnownRefs) };
}

/** Inside a block, bare `Text` keeps the size, weight and colour of the block. */
const Link = ({ to, env, label, children }: { to: string; env: Env; label?: string; children: ReactNode }) => (
  <Text style={s.link} accessibilityRole="link" accessibilityLabel={label} onPress={() => env.follow(to)} onLongPress={env.hold}>
    {children}
  </Text>
);

function words(text: string, env: Env): ReactNode {
  const hits = env.known ? refWords(text, env.known.refs) : [];
  if (!hits.length) return text;
  const out: ReactNode[] = [];
  let at = 0;
  for (const h of hits) {
    if (h.start > at) out.push(text.slice(at, h.start));
    const label = env.known!.title(h.ref);
    const dot = env.known!.dot?.(h.ref) ?? null;
    const status = env.known!.status?.(h.ref) ?? "";
    if (dot) {
      out.push(
        <Text key={`${h.start}-dot`} testID={`inline-dot-${h.ref}`} style={[s.inlineDot, { color: env.theme[dot] }]} accessibilityElementsHidden importantForAccessibility="no">
          {"●\u00A0"}
        </Text>,
      );
    }
    out.push(
      <Link key={h.start} to={h.ref} env={env} label={status ? `${label}, ${status}` : undefined}>
        {label}
      </Link>,
    );
    at = h.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function inline(tokens: Token[] | undefined, env: Env): ReactNode {
  return tokens?.map((t, i) => {
    switch (t.type) {
      case "strong":
        return <Text key={i} style={s.strong}>{inline(t.tokens, env)}</Text>;
      case "em":
        return <Text key={i} style={s.em}>{inline(t.tokens, env)}</Text>;
      case "del":
        return <Text key={i} style={s.del}>{inline(t.tokens, env)}</Text>;
      case "codespan":
        return <Text key={i} style={[s.code, { backgroundColor: env.theme.surface2 }]}>{plain((t as Tokens.Codespan).text)}</Text>;
      case "br":
        return "\n";
      case "checkbox":
        return null;
      case "link":
      case "image": {
        const { href } = t as Tokens.Link;
        const text = t.type === "link" ? inline(t.tokens, { ...env, known: null }) : (t as Tokens.Image).text || "Image";
        if (!leads(href)) return <Text key={i}>{text}</Text>;
        return (
          <Link key={i} to={href} env={env}>
            {text}
          </Link>
        );
      }
      default: {
        const nested = (t as Tokens.Text).tokens;
        return <Text key={i}>{nested ? inline(nested, env) : words(plain("text" in t ? String(t.text) : t.raw), env)}</Text>;
      }
    }
  });
}

function Code({ text }: { text: string }) {
  const theme = useTheme();
  const selectable = useContext(Selectable);
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void Clipboard.setStringAsync(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  return (
    <View style={[s.pre, { backgroundColor: theme.codeBg }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.preScroll} contentContainerStyle={s.preText}>
        <T size="sub" selectable={selectable} style={{ fontFamily: MONO }}>
          {text}
        </T>
      </ScrollView>
      <Pressable accessibilityRole="button" accessibilityLabel={copied ? "Copied" : "Copy code"} onPress={copy} style={s.copy}>
        <Glyph icon={copied ? actionIcons.check : actionIcons.copy} size={16} />
      </Pressable>
    </View>
  );
}

const cellText = (tokens: Token[]): number => tokens.reduce((n, t) => n + ("text" in t ? String(t.text).length : t.raw.length), 0);

function Table({ t }: { t: Tokens.Table }) {
  const theme = useTheme();
  const env = useEnv();
  const scale = useScale(3);
  const rows = [t.header, ...t.rows];
  const widths = t.header.map((_, c) => Math.min(Math.max(...rows.map((r) => cellText(r[c]?.tokens ?? []) * 8.4 + 20), 56), 230) * scale);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View>
        {rows.map((r, i) => (
          <View key={i} style={[s.tr, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.borderColor }]}>
            {r.map((c, j) => (
              <T key={j} size="sub" selectable={env.selectable} weight={i ? "400" : "600"} color={i ? "textPrimary" : "textSecondary"} style={[s.td, { width: widths[j], textAlign: t.align[j] ?? "left" }]}>
                {inline(c.tokens, env)}
              </T>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

/** A doc's checkbox: it shows the state and changes nothing. */
function Checkbox({ checked }: { checked: boolean }) {
  const theme = useTheme();
  const scale = useScale(3);
  const px = 22 * scale;
  return (
    <View
      accessible
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled: true }}
      style={[s.checkbox, { width: px, height: px, borderRadius: 6 * scale, marginRight: 13 * scale, marginTop: scale }, checked ? { backgroundColor: theme.surface3 } : { borderWidth: 1.5 * scale, borderColor: theme.textTertiary }]}
    >
      {checked && (
        <Svg width={px * 0.75} height={px * 0.75} viewBox={ICON_VIEW_BOX}>
          <Path d="m3.5 8.5 3 3L12.5 5" fill="none" stroke={theme.textPrimary} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
        </Svg>
      )}
    </View>
  );
}

function List({ t }: { t: Tokens.List }) {
  const scale = useScale(3);
  return (
    <View style={[s.list, t.items.some((i) => i.task) && s.tasks]}>
      {t.items.map((item, i) => (
        <View key={i} style={s.item}>
          {item.task ? (
            <Checkbox checked={!!item.checked} />
          ) : (
          <T color="textTertiary" style={{ minWidth: 17 * scale }}>
            {t.ordered ? `${Number(t.start || 1) + i}.` : "•"}
          </T>
          )}
          <View style={s.fill}>
            <Blocks tokens={item.tokens} tight {...(item.task && item.checked ? { color: "textSecondary" as const } : {})} />
          </View>
        </View>
      ))}
    </View>
  );
}

const CALLOUTS: Record<CalloutType, [color: keyof Theme, back: keyof Theme]> = {
  note: ["statusInfo", "statusInfoBg"],
  tip: ["statusSuccess", "statusSuccessBg"],
  important: ["accentPurple", "accentPurpleBg"],
  warning: ["statusWarning", "statusWarningBg"],
  caution: ["statusDanger", "statusDangerBg"],
};

function Quote({ t }: { t: Tokens.Blockquote }) {
  const theme = useTheme();
  const mark = CALLOUT_MARKER.exec(t.text);
  if (!mark)
    return (
      <View style={s.quote}>
        <Blocks tokens={t.tokens} color="textSecondary" />
      </View>
    );
  const type = mark[1]!.toLowerCase() as CalloutType;
  const [color, back] = CALLOUTS[type];
  return (
    <View style={[s.callout, { backgroundColor: theme[back] }]}>
      <T size="sub" weight="600" color={color}>
        {CALLOUT_LABEL[type]}
      </T>
      <Blocks tokens={readMarkdown(t.text.slice(mark[0].length))} />
    </View>
  );
}

type BlockText = Pick<TProps, "color">;

/** The pictures of a paragraph that holds nothing else. */
const onlyPictures = (t: Token): Tokens.Image[] | null => {
  const inner = t.type === "paragraph" ? (t.tokens ?? []).filter((x) => x.type !== "br" && x.raw.trim() !== "") : [];
  return inner.length && inner.every((x) => x.type === "image") ? (inner as Tokens.Image[]) : null;
};

/** One block; null for one with nothing to see. */
export const Block = memo(function Block({ t, first = false, ...text }: { t: Token; first?: boolean } & BlockText) {
  const env = useEnv();
  const picture = useContext(Pictures);
  switch (t.type) {
    case "space":
    case "def":
    case "checkbox":
      return null;
    case "heading":
      return (
        <T {...text} selectable={env.selectable} accessibilityRole="header" size={(t as Tokens.Heading).depth <= 2 ? "head" : "body"} weight="600" style={!first && s.heading}>
          {inline(t.tokens, env)}
        </T>
      );
    case "code":
      return <Code text={(t as Tokens.Code).text} />;
    case "list":
      return <List t={t as Tokens.List} />;
    case "table":
      return <Table t={t as Tokens.Table} />;
    case "blockquote":
      return <Quote t={t as Tokens.Blockquote} />;
    case "hr":
      return <View style={s.hr} />;
    default: {
      const pictures = picture && onlyPictures(t);
      if (pictures) return <View style={s.blocks}>{pictures.map((p, i) => <View key={i}>{picture(p.href, p.text)}</View>)}</View>;
      const nested = "tokens" in t ? t.tokens : undefined;
      return (
        <T {...text} selectable={env.selectable}>
          {nested ? inline(nested, env) : words(plain(t.raw.trim()), env)}
        </T>
      );
    }
  }
});

function Blocks({ tokens, tight = false, ...text }: { tokens: Token[]; tight?: boolean } & BlockText) {
  return (
    <View style={tight ? s.tight : s.blocks}>
      {tokens.map((t, i) => (
        <Block key={i} t={t} first={i === 0} {...text} />
      ))}
    </View>
  );
}

export const readMarkdown = (text: string, breaks = true): Token[] => lexer(text, { gfm: true, breaks }).filter((t) => t.type !== "space" && t.type !== "def");

/** The words in the native blocks, without link destinations or emphasis marks. */
export function blockWords(t: Token): string {
  if (t.type === "list") return (t as Tokens.List).items.map(blockWords).join(" ");
  if (t.type === "table") {
    const { header, rows } = t as Tokens.Table;
    return [header, ...rows].flatMap((r) => r.map((c) => c.tokens.map(blockWords).join(""))).join(" ");
  }
  if (t.type === "br" || t.type === "space") return " ";
  if ("tokens" in t && t.tokens) return t.tokens.map(blockWords).join(t.type === "blockquote" ? " " : "");
  return "text" in t ? plain(String(t.text)) : "";
}

export const Markdown = memo(function Markdown({ text, known = null, selectable = true }: { text: string; known?: Known | null; selectable?: boolean }) {
  const tokens = useMemo(() => readMarkdown(text), [text]);
  return (
    <KnownRefs.Provider value={known}>
      <Selectable.Provider value={selectable}>
        <Blocks tokens={tokens} />
      </Selectable.Provider>
    </KnownRefs.Provider>
  );
});

const s = StyleSheet.create({
  blocks: { gap: 10 },
  tight: { gap: 4 },
  fill: { flex: 1 },
  heading: { marginTop: 8 },
  strong: { fontWeight: "600" },
  em: { fontStyle: "italic" },
  del: { textDecorationLine: "line-through" },
  link: { textDecorationLine: "underline" },
  inlineDot: Platform.select({ ios: { fontSize: 11 }, default: {} }),
  code: { fontFamily: MONO, fontSize: 15 },
  pre: { borderRadius: radius.md, flexDirection: "row", alignItems: "flex-start" },
  // From the code's own width, never `flex: 1`: that starts from none, and the
  // bubble around it takes its width from what is in it.
  preScroll: { flexGrow: 1, flexShrink: 1, flexBasis: "auto" },
  preText: { padding: 14, paddingRight: 4 },
  copy: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  list: { gap: 6 },
  tasks: { gap: 14 },
  checkbox: { alignItems: "center", justifyContent: "center" },
  item: { flexDirection: "row" },
  quote: { paddingLeft: 16 },
  callout: { borderRadius: radius.md, paddingHorizontal: 16, paddingVertical: 14, gap: 6 },
  hr: { height: 8 },
  tr: { flexDirection: "row" },
  td: { paddingVertical: 8, paddingRight: 14 },
});
