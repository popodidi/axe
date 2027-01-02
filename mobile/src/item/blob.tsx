/** A stored file: a picture, a page or text as Desktop's blob widget shows it; anything else by its name and size. Share hands it to another app. */
import { formatBytes, previewKind, TEXT_PREVIEW_BYTES } from "@axe-os/client-core";
import { kindIcons, radius } from "@axe-os/tokens";
import type { File } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Image, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { keptFile } from "../files-kept";
import { useSession, useView } from "../hooks";
import { blobTarget, Follow, itemOf, type Item } from "../links";
import { session } from "../session";
import { GUTTER, useTheme } from "../theme";
import { Glyph } from "../ui/glyphs";
import { Block, readMarkdown } from "../ui/markdown";
import { Soft } from "../ui/parts";
import { T } from "../ui/text";
import { textRows } from "./doc";
import { ClosedPage } from "./page";
import { Foot, Loading, Problem, Rows, Top, missingOf, useSheet } from "./sheet";

type Got = { file?: File; error?: string };

/** The file on this phone, once `want`ed. */
function useFile(sha256: string, name: string, want: boolean): Got & { again: () => void } {
  const [got, setGot] = useState<Got>({});
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!want) return;
    const ac = new AbortController();
    keptFile(sha256, name, () => session.file(sha256, ac.signal)).then(
      (file) => !ac.signal.aborted && setGot({ file }),
      (e: unknown) => !ac.signal.aborted && setGot({ error: e instanceof Error ? e.message : String(e) }),
    );
    return () => ac.abort();
  }, [sha256, name, want, round]);
  const again = useCallback(() => {
    setGot({});
    setRound((n) => n + 1);
  }, []);
  return { ...got, again };
}

/** A picture as wide as its place, `tall` at most. */
export function Shown({ uri, label, tall, onError }: { uri: string; label: string; tall?: number; onError: () => void }) {
  const [ratio, setRatio] = useState<number | null>(null);
  return (
    <Image
      source={{ uri }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      resizeMode="contain"
      onLoad={({ nativeEvent: { source } }) => source?.width && source.height && setRatio(source.width / source.height)}
      onError={onError}
      style={[s.picture, ratio ? { aspectRatio: ratio, maxHeight: tall } : { height: 200, opacity: 0 }]}
    />
  );
}

/** A picture in a doc: a stored one opens, one from the web only shows. */
export function DocPicture({ src, alt }: { src: string; alt: string }) {
  const follow = useContext(Follow);
  const item = itemOf(src);
  const blob = item?.kind === "blob" ? item : null;
  const got = useFile(blob?.sha256 ?? "", blob?.name ?? alt, !!blob);
  const [failed, setFailed] = useState(false);
  const uri = blob ? got.file?.uri : /^(https?:|data:image\/)/i.test(src) ? src : null;
  if (failed || got.error || uri === null)
    return (
      <T color="textTertiary">
        {alt || (blob ? `blob ${blob.sha256.slice(0, 12)}` : "Unavailable image")}
        <T size="small" color="textTertiary">
          {uri === null ? "  Unsupported image source" : "  Image unavailable"}
        </T>
      </T>
    );
  if (!uri) return <View style={{ height: 200 }} />;
  const picture = <Shown uri={uri} label={alt || "Image"} onError={() => setFailed(true)} />;
  return blob ? (
    <Pressable accessibilityRole="imagebutton" accessibilityLabel={alt || "Image"} onPress={() => follow(blobTarget(blob.sha256, blob.name ?? alt))}>
      {picture}
    </Pressable>
  ) : (
    picture
  );
}

function Share({ sha256, name, size, type, file }: { sha256: string; name: string; size?: number; type?: string; file?: File }) {
  const [part, setPart] = useState<number | null>(null);
  const [error, setError] = useState("");
  const share = async () => {
    setError("");
    setPart(0);
    try {
      const it = file ?? (await keptFile(sha256, name, () => session.file(sha256, new AbortController().signal), size, setPart));
      setPart(null);
      await Sharing.shareAsync(it.uri, { mimeType: type, dialogTitle: name });
    } catch (e) {
      setPart(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Foot>
      {!!error && (
        <T size="sub" color="statusDanger" accessibilityRole="alert">
          {error}
        </T>
      )}
      <Soft label={part === null ? "Share" : part ? `Loading… ${Math.round(part * 100)}%` : "Loading…"} disabled={part !== null} onPress={() => void share()} />
    </Foot>
  );
}

function Text({ file, size, markdown }: { file: File; size: number; markdown: boolean }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    file.text().then(
      (t) => live && setText(t),
      (e: unknown) => live && setError(String(e)),
    );
    return () => void (live = false);
  }, [file]);
  const rows = useMemo(() => (text === null ? [] : markdown ? readMarkdown(text, false).map((t, i) => ({ key: String(i), el: () => <Block t={t} first={i === 0} /> })) : textRows(text)), [markdown, text]);
  if (error) return <Problem text={`Preview unavailable: ${error}`} />;
  if (text === null) return <Loading label="Loading preview…" />;
  return <Rows testID="text" rows={rows} accessibilityLabel={size ? undefined : "Empty file"} />;
}

function Page({ file, name, svg }: { file: File; name: string; svg: boolean }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void file.text().then((t) => live && setHtml(svg ? pictureOf(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(t)}`) : t));
    return () => void (live = false);
  }, [file, svg]);
  return html === null ? <Loading label="Loading preview…" /> : <ClosedPage html={html} label={name} />;
}

/** An SVG is only ever a picture of a closed page, where nothing in it runs. */
export const pictureOf = (dataUrl: string) => `<body style="margin:0"><img alt="" style="width:100%" src="${dataUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`;

export function BlobView({ item }: { item: Extract<Item, { kind: "blob" }> }) {
  const theme = useTheme();
  const { conn, sync } = useSession();
  const offline = conn.status === "offline" || sync.phase === "offline";
  const { shown } = useSheet();
  const { sha256 } = item;
  const short = sha256.slice(0, 12);
  const spec = { kind: "blob.meta", sha256 } as const;
  const view = useView(spec, shown);
  const meta = view?.meta ?? null;
  const missing = missingOf(view, !!meta, `Loading blob ${short}…`, `Unable to open blob ${short}`, spec);
  const name = meta?.name || item.name || short;
  const type = meta?.content_type?.split(";")[0];
  const kind = previewKind(meta?.content_type ?? "", name);
  const small = (meta?.size ?? 0) <= TEXT_PREVIEW_BYTES;
  const previews = kind === "image" || kind === "html" || ((kind === "text" || kind === "markdown") && small);
  const got = useFile(sha256, name, !!meta && previews);
  const [broken, setBroken] = useState(false);
  const svg = type === "image/svg+xml" || (!type && /\.svg$/i.test(name));
  const note = [type, meta?.size === undefined ? "" : formatBytes(meta.size)].filter(Boolean).join(" · ");

  let body;
  if (missing) body = missing;
  else if (!previews) body = <T color="textSecondary" style={s.words}>{kind === "download" ? `Binary file (${meta!.size === undefined ? "—" : formatBytes(meta!.size)}). Share it to open it in another app.` : "Too large to show here. Share it to open it in another app."}</T>;
  else if (got.error || broken)
    body =
      !broken && offline && got.error !== "Not found" && !got.error?.includes("sign-in") ? (
        <T color="textSecondary" testID="not-saved" style={s.words}>
          Not saved on this device
        </T>
      ) : (
        <Problem text={broken ? `Preview unavailable for ${name}.` : `Preview unavailable: ${got.error}`} onRetry={broken ? undefined : got.again} />
      );
  else if (!got.file) body = <Loading label="Loading preview…" />;
  else if (kind === "html" || (kind === "image" && svg)) body = <Page file={got.file} name={name} svg={kind === "image"} />;
  else if (kind === "image")
    body = (
      <ScrollView testID="image" style={s.fill} contentContainerStyle={s.stage} maximumZoomScale={Platform.OS === "ios" ? 5 : undefined} nestedScrollEnabled>
        <View style={[s.frame, { backgroundColor: theme.surface2 }]}>
          <Shown uri={got.file.uri} label={name} onError={() => setBroken(true)} />
        </View>
      </ScrollView>
    );
  else body = <Text file={got.file} size={meta!.size ?? 0} markdown={kind === "markdown"} />;

  return (
    <>
      <Top item={item} icon={<Glyph icon={kindIcons.blob} size={20} color="textSecondary" />} title={name} subtitle={note} />
      <View style={s.fill}>{body}</View>
      {meta && <Share sha256={sha256} name={name} size={meta.size} type={type} file={got.file} />}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  words: { paddingHorizontal: GUTTER, paddingVertical: 12 },
  stage: { paddingHorizontal: 14, paddingVertical: 8 },
  frame: { borderRadius: radius.lg, overflow: "hidden" },
  picture: { width: "100%" },
});
