/** A doc of the store, by its kind as on Desktop (doc-preset.tsx): prose, a page, a picture, a table, code or text; a folder's files one after another. */
import type { DocBody } from "@axe-os/api-types";
import { docKind, fullDate, imageSrc, parseDelimited, prettyJson, splitFrontmatter } from "@axe-os/client-core";
import { kindIcons, refIcons } from "@axe-os/tokens";
import type { Tokens } from "marked";
import { useCallback, useContext, useMemo, useRef, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { useView } from "../hooks";
import { docTarget, Follow, parseLink, type Item } from "../links";
import { codeIcon, Glyph } from "../ui/glyphs";
import { Block, headingAt, Pictures, readMarkdown } from "../ui/markdown";
import { Soft } from "../ui/parts";
import { MONO, T } from "../ui/text";
import { clock } from "../ui/message";
import { DocPicture, pictureOf, Shown } from "./blob";
import { ClosedPage } from "./page";
import { Rows, Top, missingOf, useSheet, type Row } from "./sheet";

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

export function DocView({ item }: { item: Extract<Item, { kind: "doc" }> }) {
  const { path, version } = item;
  const { shown } = useSheet();
  const outer = useContext(Follow);
  const spec = { kind: "doc.detail", path, ...(version ? { version } : {}) } as const;
  const view = useView(spec, shown);
  const versions = useView({ kind: "doc.log", path }, shown)?.versions;
  const doc = view?.doc ?? null;
  const missing = missingOf(view, !!doc, `Opening ${path}…`, `Unable to open ${path}`, spec);
  const [source, setSource] = useState(false);

  const folder = doc?.kind === "folder";
  const kind = doc && !folder ? docKind(doc.path, doc.content ?? "", doc.content_type) : null;
  const front = useMemo(() => (kind === "markdown" ? splitFrontmatter(doc!.content ?? "") : null), [doc, kind]);
  const all = useMemo(() => (doc ? (source ? textRows(doc.content ?? "") : rowsOf(doc)) : []), [doc, source]);
  const name = path.split("/").filter(Boolean).pop() ?? path;
  const title = front?.meta.find(([k]) => k === "title")?.[1] || name;
  // The header has the title already.
  const blocks = useMemo(() => (front ? readMarkdown(front.body, false) : []), [front]);
  const repeats = blocks[0]?.type === "heading" && (blocks[0] as Tokens.Heading).text.trim() === title;
  const rows = repeats ? all.slice(1) : all;

  const is = versions?.find((v) => v.version === doc?.version);
  const old = !!version && !!versions?.length && versions[0]!.version !== doc?.version;
  const by = [is?.author?.replace(/^bot:/, ""), `updated ${clock(is?.at ?? doc?.updated_at ?? "")}`].filter(Boolean).join(" · ");

  const list = useRef<FlatList<Row>>(null);
  const follow = useCallback(
    (target: string) => {
      const l = parseLink(target);
      if (l.kind !== "anchor") return outer(target);
      const at = headingAt(blocks, l.hash) - (repeats ? 1 : 0);
      if (at >= 0) list.current?.scrollToIndex({ index: at, animated: true });
      else if (repeats && at === -1 && headingAt(blocks, l.hash) === 0) list.current?.scrollToOffset({ offset: 0 });
    },
    [blocks, outer, repeats],
  );

  return (
    <Follow.Provider value={follow}>
      <Pictures.Provider value={picture}>
        <Top
          item={item}
          icon={<Glyph icon={folder ? refIcons.folder : kindIcons.doc} size={20} color="textSecondary" />}
          title={title}
          subtitle={path === title ? undefined : path}
          menu={kind === "html" ? [{ label: source ? "Show page" : "Show code", icon: source ? kindIcons.doc : codeIcon, onPress: () => setSource(!source) }] : undefined}
        />
        {missing ??
          (kind === "html" && !source ? (
            <ClosedPage html={doc!.content ?? ""} label={title} />
          ) : (
            <Rows
              ref={list}
              testID="doc"
              rows={rows}
              onScrollToIndexFailed={({ index, averageItemLength }) => {
                // Not laid out yet: near it first, then to it.
                list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
                setTimeout(() => list.current?.scrollToIndex({ index, animated: false }), 80);
              }}
              ListHeaderComponent={
                <View style={s.head}>
                  {old ? (
                    <>
                      <T size="sub" color="textSecondary">
                        An older version{is?.at ? `, ${fullDate(is.at)}` : ""}
                        {is?.author ? ` by ${is.author}` : ""}. Read only.
                      </T>
                      <Soft label="Current version" onPress={() => outer(docTarget(path))} />
                    </>
                  ) : (
                    <T size="small" color="textTertiary">
                      {by}
                    </T>
                  )}
                </View>
              }
            />
          ))}
      </Pictures.Provider>
    </Follow.Provider>
  );
}

const s = StyleSheet.create({
  head: { gap: 10, paddingBottom: 4 },
  source: { fontFamily: MONO },
  file: { marginTop: 16 },
  svg: { height: 320 },
});
