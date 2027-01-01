/** A doc of the store, by its kind as on Desktop (doc-preset.tsx): prose, a page, a picture, a table, code or text; a folder's files one after another. */
import type { DocBody, DocVersion } from "@axe-os/api-types";
import { docKind, fullDate, imageSrc, parseDelimited, prettyJson, splitFrontmatter } from "@axe-os/client-core";
import { actionIcons, controlHeight, kindIcons, radius, refIcons } from "@axe-os/tokens";
import * as Sharing from "expo-sharing";
import type { Tokens } from "marked";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Alert, BackHandler, FlatList, Modal, Pressable, StyleSheet, View } from "react-native";
import { docFile } from "../files-kept";
import { useView } from "../hooks";
import { Follow, parseLink, type Item } from "../links";
import { GUTTER, useTheme } from "../theme";
import { codeIcon, Glyph } from "../ui/glyphs";
import { Block, Pictures, readMarkdown } from "../ui/markdown";
import { MONO, T } from "../ui/text";
import { clock } from "../ui/message";
import { DocPicture, pictureOf, Shown } from "./blob";
import { ClosedPage } from "./page";
import { Comments, LinkButton } from "./comments";
import { passages, type Passages } from "./passages";
import { Rows, SheetContext, Top, missingOf, useSheet, type Row } from "./sheet";

/** One text view holds this many lines: long files stay quick to scroll. */
const LINES = 40;

/** Source or plain text, its lines wrapped. */
export function textRows(text: string, key = "text"): Row[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  const rows: Row[] = [];
  for (let i = 0; i < lines.length; i += LINES) {
    const part = lines.slice(i, i + LINES).join("\n");
    rows.push({
      key: `${key}-${i}`,
      el: () => (
        <T size="sub" selectable style={s.source}>
          {part}
        </T>
      ),
    });
  }
  return rows;
}

const cell = (text: string) => ({ text, tokens: [{ type: "text", raw: text, text }], header: false, align: null });

function tableRows(text: string, tab: boolean, key: string): Row[] {
  const [header = [], ...rows] = parseDelimited(text, tab ? "\t" : ",");
  // Every part has the same columns: their widths come from all of it.
  const t = { type: "table", raw: "", align: header.map(() => null), header: header.map(cell), rows: rows.slice(0, 500).map((r) => header.map((_, i) => cell(r[i] ?? ""))) } as unknown as Tokens.Table;
  return [
    { key, el: () => <Block t={t} /> },
    ...(rows.length > 500 ? [{ key: `${key}-more`, el: () => <T color="textTertiary">The first 500 of {rows.length.toLocaleString()} rows.</T> }] : []),
  ];
}

function fileRows(path: string, content: string, type: string | undefined, key: string): Row[] {
  switch (docKind(path, content, type)) {
    case "markdown":
      return readMarkdown(splitFrontmatter(content).body, false).map((t, i) => ({ key: `${key}-${i}`, el: () => <Block t={t} first={i === 0} /> }));
    case "table":
      return tableRows(content, /\.tsv$/i.test(path) || !!type?.includes("tab-separated"), key);
    case "image": {
      const src = imageSrc(path, content, type)!;
      return [{ key, el: () => (src.startsWith("data:image/svg") ? <View style={s.svg}><ClosedPage html={pictureOf(src)} label={path} /></View> : <Shown uri={src} label={path} onError={() => {}} />) }];
    }
    case "binary":
      return [{ key, el: () => <T color="textTertiary">Binary content, no inline preview.</T> }];
    default:
      return textRows(/\.json$/i.test(path) ? prettyJson(content) : content, key);
  }
}

const rowsOf = (doc: DocBody): Row[] =>
  doc.kind === "folder" && doc.files
    ? doc.files.flatMap((f, i) => [
        {
          key: `name-${i}`,
          el: () => (
            <T weight="600" accessibilityRole="header" style={i > 0 && s.file}>
              {f.path}
            </T>
          ),
        },
        ...fileRows(f.path || doc.path, f.content, undefined, `file-${i}`),
      ])
    : fileRows(doc.path, doc.content ?? "", doc.content_type, "doc");

const picture = (src: string, alt: string) => <DocPicture src={src} alt={alt} />;

type Panel = "Contents" | "History" | "Comments";

function Contents({ index, jump }: { index: Passages; jump: (block: number) => void }) {
  return (
    <Rows rows={index.headings.map(({ index, depth, text }) => ({
      key: String(index),
      el: () => (
        <Pressable accessibilityRole="button" onPress={() => jump(index)} style={({ pressed }) => [s.choice, { paddingLeft: (depth - 1) * 10 }, pressed && s.pressed]}>
          <T weight={depth === 1 ? "600" : "400"}>{text}</T>
        </Pressable>
      ),
    }))} />
  );
}

function History({ versions, shown, choose }: { versions: DocVersion[]; shown?: string; choose: (version?: string) => void }) {
  const rows = versions.map((v, i) => ({
    key: v.version,
    el: () => (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: v.version === shown }}
        onPress={() => choose(i ? v.version : undefined)}
        style={({ pressed }) => [s.choice, pressed && s.pressed]}
      >
        <T weight="600">{v.message || v.version}</T>
        <T size="sub" color="textSecondary">{[!i && "Current version", v.author, fullDate(v.at)].filter(Boolean).join(" · ")}</T>
      </Pressable>
    ),
  }));
  return <Rows rows={rows} />;
}

export function DocView({ item }: { item: Extract<Item, { kind: "doc" }> }) {
  const { path } = item;
  const sheet = useSheet();
  const theme = useTheme();
  const outer = useContext(Follow);
  const [version, select] = useState(item.version);
  const [panel, open] = useState<Panel | null>(null);
  const [wide, setWide] = useState(false);
  const [source, setSource] = useState(false);
  const [sharing, setSharing] = useState(false);
  const spec = { kind: "doc.detail", path, ...(version ? { version } : {}) } as const;
  const view = useView(spec, sheet.shown);
  const logSpec = { kind: "doc.log", path } as const;
  const log = useView(logSpec, sheet.shown);
  const versions = log?.versions ?? [];
  const doc = view?.doc ?? null;
  const missing = missingOf(view, !!doc, `Opening ${path}…`, `Unable to open ${path}`, spec);
  const folder = doc?.kind === "folder";
  const kind = doc && !folder ? docKind(doc.path, doc.content ?? "", doc.content_type) : null;
  const front = useMemo(() => (kind === "markdown" ? splitFrontmatter(doc!.content ?? "") : null), [doc, kind]);
  const name = path.split("/").filter(Boolean).pop() ?? path;
  const title = front?.meta.find(([k]) => k === "title")?.[1] || name;
  const blocks = useMemo(() => (front ? readMarkdown(front.body, false) : []), [front]);
  const index = useMemo(() => passages(blocks), [blocks]);
  const rail = wide && index.headings.length > 0;
  useEffect(() => {
    if (panel === "Contents" && (rail || !index.headings.length)) open(null);
  }, [panel, rail, index]);
  const repeats = index.headings[0]?.index === 0 && index.headings[0].text === title;
  const [mark, setMark] = useState<number>();
  const rows = useMemo<Row[]>(() => {
    if (!doc) return [];
    if (kind === "html" && source) return textRows(doc.content ?? "");
    if (!front) return rowsOf(doc);
    return blocks.slice(repeats ? 1 : 0).map((t, i) => ({
      key: `doc-${i}`,
      el: () => {
        const block = <Block t={t} first={!i} />;
        return i === mark ? <View style={{ backgroundColor: theme.selectionBg }}>{block}</View> : block;
      },
    }));
  }, [doc, source, kind, front, blocks, repeats, mark, theme]);
  const is = versions.find((v) => v.version === doc?.version);
  const old = !!version && !!versions.length && versions[0]?.version !== doc?.version;
  const by = [is?.author?.replace(/^bot:/, ""), `updated ${clock(is?.at ?? doc?.updated_at ?? "")}`].filter(Boolean).join(" · ");

  const list = useRef<FlatList<Row>>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tries = useRef(0);
  const cancel = () => clearTimeout(retry.current);
  useEffect(() => {
    setMark(undefined);
    return cancel;
  }, [doc?.version]);
  const jump = useCallback((block: number) => {
    open(null);
    cancel();
    tries.current = 0;
    const at = block - (repeats ? 1 : 0);
    setMark(at);
    if (at < 0) list.current?.scrollToOffset({ offset: 0 });
    else list.current?.scrollToIndex({ index: at, animated: true });
  }, [repeats]);
  const follow = useCallback((target: string) => {
    const l = parseLink(target);
    if (l.kind !== "anchor") return outer(target);
    const at = index.heading(l.hash);
    if (at !== undefined) jump(at);
  }, [index, jump, outer]);
  const back = () => open(null);
  useEffect(() => {
    if (!panel || !sheet.shown) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => { back(); return true; });
    return () => sub.remove();
  }, [panel, sheet.shown]);
  const choose = (next?: string) => {
    select(next);
    setSource(false);
    back();
  };
  const share = async () => {
    if (doc?.content === undefined || sharing) return;
    setSharing(true);
    try {
      const file = await docFile(name, doc.content);
      await Sharing.shareAsync(file.uri, { dialogTitle: name, mimeType: doc.content_type });
    } catch (e) {
      Alert.alert("Unable to share this doc", e instanceof Error ? e.message : String(e));
    } finally {
      setSharing(false);
    }
  };
  const page = kind === "html" && !source;
  const current = version && <LinkButton label="Current version" onPress={() => choose()} />;
  const contents = <Contents index={index} jump={jump} />;
  return (
    <Follow.Provider value={follow}>
      <Pictures.Provider value={picture}>
        <View testID="doc-view" style={s.fill} onLayout={(e) => setWide(e.nativeEvent.layout.width >= 680)}
          pointerEvents={panel ? "none" : "auto"} accessibilityElementsHidden={!!panel} importantForAccessibility={panel ? "no-hide-descendants" : "auto"}>
          <Top
            item={{ ...item, version }}
            icon={<Glyph icon={folder ? refIcons.folder : kindIcons.doc} size={20} color="textSecondary" />}
            title={title}
            subtitle={page && old ? "An older version" : path === title ? undefined : path}
            menu={[
              ...(kind === "html" ? [{ label: source ? "Show page" : "Show code", icon: source ? kindIcons.doc : codeIcon, onPress: () => setSource(!source) }] : []),
              ...(doc?.content !== undefined && !folder ? [{ label: "Share", icon: actionIcons.show, disabled: sharing, onPress: share }] : []),
            ]}
          />
          <View style={s.actions}>
            {!rail && index.headings.length > 0 && <LinkButton label="Contents" onPress={() => open("Contents")} />}
            <LinkButton label="History" onPress={() => open("History")} />
            {doc && !folder && <LinkButton label="Comments" onPress={() => open("Comments")} />}
            {current}
          </View>
          {missing ?? (
            <View style={s.reader}>
              {rail && <View style={[s.rail, { borderColor: theme.borderColor }]}><T style={s.label} weight="600">Contents</T>{contents}</View>}
              {page ? <ClosedPage html={doc!.content ?? ""} label={title} /> : (
                <Rows
                  key={version ?? "current"}
                  ref={list}
                  testID="doc"
                  rows={rows}
                  onScrollBeginDrag={() => { cancel(); setMark(undefined); }}
                  onScrollToIndexFailed={({ index, averageItemLength }) => {
                    // A long document lays out in batches. Stop if the estimate never converges.
                    if (++tries.current > 8) return;
                    list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
                    cancel();
                    retry.current = setTimeout(() => list.current?.scrollToIndex({ index, animated: false }), 80);
                  }}
                  ListHeaderComponent={
                    <T size="small" color="textTertiary">
                      {old ? `An older version${is?.at ? ", " + fullDate(is.at) : ""}${is?.author ? " by " + is.author : ""}.` : by}
                    </T>
                  }
                />
              )}
            </View>
          )}
        </View>
        {panel === "Contents" && sheet.full ? (
          <Modal transparent animationType="slide" onRequestClose={back}>
            <Pressable style={[s.fill, { backgroundColor: theme.backdrop }]} onPress={back} accessible={false} />
            <SheetContext.Provider value={{ shown: sheet.shown, close: back }}>
              <View style={[s.drawer, { backgroundColor: theme.surface1 }]} accessibilityViewIsModal>
                <Top title="Contents" />
                {contents}
              </View>
            </SheetContext.Provider>
          </Modal>
        ) : panel && (
          <SheetContext.Provider value={{ ...sheet, back }}>
            <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.surface1 }]} accessibilityViewIsModal>
              <Top title={panel} subtitle={path} />
              {panel === "Contents" && contents}
              {panel === "History" && (missingOf(log, !!versions.length, "Loading history…", "Unable to load history", logSpec) ??
                <History versions={versions} shown={doc?.version} choose={choose} />)}
              {panel === "Comments" && doc && <Comments doc={doc} index={index} jump={jump} />}
            </View>
          </SheetContext.Provider>
        )}
      </Pictures.Provider>
    </Follow.Provider>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  drawer: { height: "72%", borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl },
  reader: { flex: 1, flexDirection: "row" },
  rail: { width: "32%", maxWidth: 320, borderRightWidth: StyleSheet.hairlineWidth },
  label: { paddingHorizontal: GUTTER, paddingTop: 8 },
  actions: { paddingHorizontal: GUTTER, flexDirection: "row", flexWrap: "wrap", columnGap: 20 },
  choice: { minHeight: controlHeight.touch, justifyContent: "center", gap: 4, paddingVertical: 6 },
  pressed: { opacity: 0.6 },
  source: { fontFamily: MONO },
  file: { marginTop: 16 },
  svg: { height: 320 },
});
