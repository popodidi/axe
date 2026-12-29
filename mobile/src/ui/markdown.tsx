/** A message's Markdown as native text. HTML stays text; a link opens in the browser, `http(s)` only. */
import { actionIcons, controlHeight, radius } from "@axe-os/tokens";
import * as Clipboard from "expo-clipboard";
import { lexer, type Token, type Tokens } from "marked";
import { memo, useMemo, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useTheme } from "../theme";
import { Glyph, useScale } from "./glyphs";
import { MONO, T, type TProps } from "./text";

export const webLink = (href: string) => (/^https?:\/\/[^\s]+$/i.test(href) ? href : null);

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]);

function inline(tokens: Token[] | undefined, code: string): ReactNode {
  return tokens?.map((t, i) => {
    switch (t.type) {
      case "strong":
        return <T key={i} style={s.strong}>{inline(t.tokens, code)}</T>;
      case "em":
        return <T key={i} style={s.em}>{inline(t.tokens, code)}</T>;
      case "del":
        return <T key={i} style={s.del}>{inline(t.tokens, code)}</T>;
      case "codespan":
        return <T key={i} style={[s.code, { backgroundColor: code }]}>{plain((t as Tokens.Codespan).text)}</T>;
      case "br":
        return "\n";
      case "link":
      case "image": {
        const href = webLink((t as Tokens.Link).href);
        const text = t.type === "link" ? inline(t.tokens, code) : (t as Tokens.Image).text || "Image";
        if (!href) return <T key={i}>{text}</T>;
        return (
          <T key={i} style={s.link} accessibilityRole="link" onPress={() => void Linking.openURL(href).catch(() => {})}>
            {text}
          </T>
        );
      }
      default: {
        const nested = (t as Tokens.Text).tokens;
        return nested ? <T key={i}>{inline(nested, code)}</T> : plain("text" in t ? String(t.text) : t.raw);
      }
    }
  });
}

function Code({ text }: { text: string }) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void Clipboard.setStringAsync(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  return (
    <View style={[s.pre, { backgroundColor: theme.codeBg }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.fill} contentContainerStyle={s.preText}>
        <T size="sub" selectable style={{ fontFamily: MONO }}>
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
  const scale = useScale(3);
  const rows = [t.header, ...t.rows];
  const widths = t.header.map((_, c) => Math.min(Math.max(...rows.map((r) => cellText(r[c]?.tokens ?? []) * 8.4 + 20), 56), 230) * scale);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View>
        {rows.map((r, i) => (
          <View key={i} style={[s.tr, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.borderColor }]}>
            {r.map((c, j) => (
              <T key={j} size="sub" selectable weight={i ? "400" : "600"} color={i ? "textPrimary" : "textSecondary"} style={[s.td, { width: widths[j], textAlign: t.align[j] ?? "left" }]}>
                {inline(c.tokens, theme.surface2)}
              </T>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function List({ t }: { t: Tokens.List }) {
  const scale = useScale(3);
  return (
    <View style={s.list}>
      {t.items.map((item, i) => (
        <View key={i} style={s.item}>
          <T color="textTertiary" style={{ minWidth: 17 * scale }}>
            {item.task ? (item.checked ? "☑" : "☐") : t.ordered ? `${Number(t.start || 1) + i}.` : "•"}
          </T>
          <View style={s.fill}>
            <Blocks tokens={item.tokens} tight />
          </View>
        </View>
      ))}
    </View>
  );
}

function Blocks({ tokens, tight = false, ...text }: { tokens: Token[]; tight?: boolean } & Pick<TProps, "color">) {
  const theme = useTheme();
  const code = theme.surface2;
  return (
    <View style={tight ? s.tight : s.blocks}>
      {tokens.map((t, i) => {
        switch (t.type) {
          case "space":
          case "def":
          case "checkbox":
            return null;
          case "heading":
            return (
              <T key={i} {...text} selectable accessibilityRole="header" size={(t as Tokens.Heading).depth <= 2 ? "head" : "body"} weight="600" style={i > 0 && s.heading}>
                {inline(t.tokens, code)}
              </T>
            );
          case "code":
            return <Code key={i} text={(t as Tokens.Code).text} />;
          case "list":
            return <List key={i} t={t as Tokens.List} />;
          case "table":
            return <Table key={i} t={t as Tokens.Table} />;
          case "blockquote":
            return (
              <View key={i} style={s.quote}>
                <Blocks tokens={(t as Tokens.Blockquote).tokens} color="textSecondary" />
              </View>
            );
          case "hr":
            return <View key={i} style={s.hr} />;
          default: {
            const nested = "tokens" in t ? t.tokens : undefined;
            return (
              <T key={i} {...text} selectable>
                {nested ? inline(nested, code) : plain(t.raw.trim())}
              </T>
            );
          }
        }
      })}
    </View>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const tokens = useMemo(() => lexer(text, { gfm: true, breaks: true }), [text]);
  return <Blocks tokens={tokens} />;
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
  code: { fontFamily: MONO, fontSize: 15 },
  pre: { borderRadius: radius.md, flexDirection: "row", alignItems: "flex-start" },
  preText: { padding: 14, paddingRight: 4 },
  copy: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, alignItems: "center", justifyContent: "center" },
  list: { gap: 6 },
  item: { flexDirection: "row" },
  quote: { paddingLeft: 16 },
  hr: { height: 8 },
  tr: { flexDirection: "row" },
  td: { paddingVertical: 8, paddingRight: 14 },
});
