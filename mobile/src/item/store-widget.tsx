/**
 * A widget a bot made, as Desktop runs it: its published bundle in a page that
 * is closed off (modules/closed-web-view), which reads through `WidgetSession`
 * and has nothing else of the app. In a sheet, or over the whole screen from a pin.
 */
import {
  CANVAS_WIDGET_SCHEMA_VERSION,
  checkWidgetBundle,
  isStoreManifestUpdate,
  MAX_WIDGET_BUNDLE_BYTES,
  readsOf,
  resourceRefToLink,
  storeWidgetManifestPath,
  validateManifest,
  validateWebUrl,
  widgetMaker,
  WidgetSession,
  type ResourceOpenRef,
  type WidgetManifest,
} from "@axe-os/client-core";
import { kindIcons } from "@axe-os/tokens";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AccessibilityInfo, Alert, Platform, StyleSheet, useColorScheme, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ClosedWebView, sha256, type Closed, type ClosedWebViewRef } from "../../modules/closed-web-view";
import { bytesOf, existingKeptFile, keptFile } from "../files-kept";
import { useAttended, useView } from "../hooks";
import { Follow, type Item } from "../links";
import { session } from "../session";
import { useTheme } from "../theme";
import { reloadIcon, Glyph } from "../ui/glyphs";
import { Soft } from "../ui/parts";
import { T } from "../ui/text";
import { Foot, Grow, Loading, Problem, Top, useSheet } from "./sheet";
import { OtherView } from "./other";
import { widgetPage } from "./widget-page";

/** No widget on a phone needs more views at once than this. */
const MOST_VIEWS = 64;
const LOADING = "Loading the widget…";

/**
 * How long a page may take to start, and then to draw something. WebKit has no
 * limit of its own: iOS can hold the start of its processes for minutes, and
 * until then there is no page. Each page gets both, and the first is loaded
 * again by itself.
 */
const START_MS = 20_000;
const BLANK_MS = 10_000;
/** A connection that broke off without a word would let the bundle wait for ever. */
const BUNDLE_MS = 60_000;

/** A sheet follows a widget's height this many times: one that is always a little higher than its page would never end. */
const MOST_STEPS = 12;

/** What each widget keeps between two times it is open (`setState`), while the app runs. */
const kept = new Map<string, Record<string, unknown>>();

/** The bundle a manifest names, whole and unchanged. Cached on disk only after integrity check passes. */
async function loadBundle(manifest: WidgetManifest, signal: AbortSignal) {
  if (manifest.entry.kind !== "blob") return { ok: false as const, error: "It has no bundle" };
  let fetched: { sha: string; bytes: Uint8Array } | null = null;
  const checked = await checkWidgetBundle(
    manifest.entry.ref,
    async (sha) => {
      const name = `${sha}.js`;
      const saved = existingKeptFile(sha, name);
      if (saved) {
        try {
          const all = await saved.bytes();
          if (all.byteLength <= MAX_WIDGET_BUNDLE_BYTES) return { ok: true, value: all };
        } catch {
          // Fall through to fetch if cached file could not be read.
        }
      }
      const r = await session.file(sha, signal);
      if (!r.ok || !r.body) return { ok: false, status: r.status, error: r.status === 404 ? "Its bundle is not on the server any more" : `The server answered ${r.status}` };
      const all = await bytesOf(r, MAX_WIDGET_BUNDLE_BYTES);
      if (!all) return { ok: false, status: 413, error: "Its bundle is too large" };
      fetched = { sha, bytes: all };
      return { ok: true, value: all };
    },
    { maxBytes: MAX_WIDGET_BUNDLE_BYTES, sha256, decode: (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes) },
  );
  if (checked.ok && fetched) {
    const { sha, bytes } = fetched as { sha: string; bytes: Uint8Array };
    void keptFile(sha, `${sha}.js`, async () => new Response(new Blob([bytes as unknown as BlobPart]), { status: 200 }), bytes.byteLength).catch(() => {});
  }
  return checked;
}

const CLOSED: Record<Closed, string> = {
  flood: "This widget was stopped: it sent too much at once.",
  left: "This widget was stopped: it tried to leave its page.",
  crashed: "This widget stopped working.",
  too_old: Platform.OS === "ios" ? "This iPhone can’t show a bot’s widget safely: that needs iOS 17 or later." : "This phone can’t show a bot’s widget safely until Android System WebView is updated.",
};

/** What a widget may open: an item of this server, or a page of the web over HTTPS. */
function linkOf(ref: ResourceOpenRef): string | null {
  const link = resourceRefToLink(ref);
  if (!link || ref.kind !== "browser") return link;
  const web = validateWebUrl(link, (url) => new URL(url));
  return web.ok && web.parsed.protocol === "https:" ? web.url : null;
}

type Trouble = { text: string; retry: boolean };

/** A manifest doc read as a widget this version can run, or why it is not one. */
function read(id: string, content: string | undefined): WidgetManifest | string {
  let raw: unknown;
  try {
    raw = JSON.parse(content ?? "");
  } catch {
    return "This widget’s manifest is damaged.";
  }
  const schema = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (typeof schema === "string" && schema !== CANVAS_WIDGET_SCHEMA_VERSION && schema.startsWith("canvas.widget.")) return "This widget needs a newer version of Axe.";
  const checked = validateManifest(raw);
  if (!checked.ok || checked.value.source !== "store" || checked.value.id !== id) return "This widget’s manifest is damaged.";
  return checked.value;
}

/** Raises the sheet until the whole widget is in sight. */
function useRoom(web: RefObject<ClosedWebViewRef | null>) {
  const grow = useContext(Grow);
  const at = useRef({ page: 0, view: 0, raised: -1, steps: 0 });
  return (now: { page?: number; view?: number }) => {
    const a = Object.assign(at.current, now);
    // Raised, it says its new height first.
    if (!grow || !a.view || a.page - a.view < 1 || a.view === a.raised || a.steps === MOST_STEPS) return;
    a.raised = a.view;
    a.steps++;
    const height = grow(a.page - a.view);
    if (Platform.OS === "android") void web.current?.raiseSheet?.(height).catch(() => {});
  };
}

type RunningProps = { manifest: WidgetManifest; code: string; inSight: boolean; onTitle: (title: string) => void; onTrouble: (t: Trouble) => void; onReload: () => void };

function Running(props: RunningProps) {
  const [again, setAgain] = useState(false);
  return <RunningPage key={String(again)} {...props} onLate={again ? undefined : () => setAgain(true)} />;
}

/** `onLate`: the page showed nothing in its time. Absent for the last one, which stays and may still come. */
function RunningPage({ manifest, code, inSight, onTitle, onTrouble, onReload, onLate }: RunningProps & { onLate?: () => void }) {
  const look = useColorScheme() === "light" ? "light" : "dark";
  const theme = useTheme();
  const { full } = useSheet();
  const { fontScale } = useWindowDimensions();
  const follow = useContext(Follow);
  const web = useRef<ClosedWebViewRef>(null);
  const room = useRoom(web);
  const [ran, setRan] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const [late, setLate] = useState(false);
  const giveUp = useRef(() => {});
  giveUp.current = onLate ?? (() => setLate(true));
  useEffect(() => {
    if (drawn || !inSight) return;
    const t = setTimeout(() => giveUp.current(), ran ? BLANK_MS : START_MS);
    return () => clearTimeout(t);
  }, [ran, drawn, inSight]);
  // One that runs and draws nothing the phone can tell from an empty page is shown as it is.
  const covered = !drawn && !(late && ran);
  const now = useRef<{ theme: "light" | "dark"; inSight: boolean; follow: typeof follow; onTitle: typeof onTitle; onTrouble: typeof onTrouble; reduced: boolean; reader: boolean }>({ theme: look, inSight, follow, onTitle, onTrouble, reduced: false, reader: false });
  Object.assign(now.current, { theme: look, inSight, follow, onTitle, onTrouble });
  const page = useMemo(() => widgetPage({ minWidth: manifest.sizing.minWidth, scale: fontScale }), [manifest, fontScale]);

  const running = useMemo(() => {
    const post = (m: object) => void web.current?.post(JSON.stringify(m)).catch(() => {});
    let asking = false;
    const asked = (link: string) => {
      if (asking || !now.current.inSight) return;
      asking = true;
      const end = () => (asking = false);
      Alert.alert(`${manifest.title} wants to open ${/^https:/.test(link) ? "a web page" : "something"}`, link, [{ text: "Cancel", style: "cancel", onPress: end }, { text: "Open", onPress: () => (end(), now.current.follow(link)) }], { onDismiss: end });
    };
    const s = new WidgetSession({
      manifest,
      hub: session.hub,
      post,
      paused: !now.current.inSight,
      maxSubscriptions: MOST_VIEWS,
      init: () => ({
        paneId: "phone",
        windowId: "main",
        theme: now.current.theme,
        reducedMotion: now.current.reduced,
        focused: true,
        visible: now.current.inSight,
        configRev: 1,
        config: manifest.defaults,
        bindings: {},
        uiState: kept.get(manifest.id),
        bundleCode: code,
      }),
      onHealth: (h) => h.status === "error" && now.current.onTrouble({ text: `This widget had a problem: ${h.error ?? "unknown"}`, retry: true }),
      onTitle: (title) => now.current.onTitle(title),
      onOpen: (ref) => {
        const link = linkOf(ref);
        if (!link || !now.current.inSight) return;
        // An address can carry what the widget has read: the person sees it first.
        if (ref.kind === "browser") asked(link);
        else now.current.follow(link);
      },
      onState: (state) => void kept.set(manifest.id, state),
      onBlocked: () => {},
      // A screen reader's press may not be seen as a tap: then the person says so.
      onUnpressed: (ref) => {
        const link = now.current.reader && linkOf(ref);
        if (link) asked(link);
      },
    });
    return { s, post };
  }, [manifest, code]);

  useEffect(() => () => running.s.close(), [running]);
  useEffect(() => {
    running.s.setPaused(!inSight);
    if (running.s.running) running.post({ type: "env", theme: look, visible: inSight });
  }, [running, inSight, look]);
  useEffect(() => {
    const reduced = (on: boolean) => {
      now.current.reduced = on;
      if (running.s.running) running.post({ type: "env", reducedMotion: on });
    };
    const reader = (on: boolean) => void (now.current.reader = on);
    void AccessibilityInfo.isReduceMotionEnabled().then(reduced);
    void AccessibilityInfo.isScreenReaderEnabled().then(reader);
    const subs = [AccessibilityInfo.addEventListener("reduceMotionChanged", reduced), AccessibilityInfo.addEventListener("screenReaderChanged", reader)];
    return () => subs.forEach((x) => x.remove());
  }, [running]);

  return (
    <View style={s.fill}>
      {late && ran && !drawn && <Problem text="This widget shows nothing so far." label="Reload" onRetry={onReload} />}
      {/* On Android it is not hidden meanwhile: its web view loses a page's words for screen readers now and then as it is. */}
      <View style={s.fill} accessibilityElementsHidden={covered}>
        <ClosedWebView
          ref={web}
          testID={!covered ? "store-widget" : "store-widget-loading"}
          style={s.fill}
          page={page}
          paused={!inSight}
          onMessage={({ nativeEvent: { data, at } }) => {
            let message: unknown;
            try {
              message = JSON.parse(data);
            } catch {
              return;
            }
            running.s.receive(message, at);
            if (running.s.running) setRan(true);
          }}
          onTap={({ nativeEvent }) => running.s.notePress(true, nativeEvent.at)}
          onClosed={({ nativeEvent: { why } }) => {
            running.s.close();
            onTrouble({ text: CLOSED[why] ?? CLOSED.crashed, retry: why !== "too_old" });
          }}
          onDrawn={() => setDrawn(true)}
          // One as high as its view may be lower: that says nothing once the view is.
          onHeight={({ nativeEvent: { height, view } }) => room({ page: height - view < 1 ? 0 : height })}
          onLayout={({ nativeEvent }) => room({ view: nativeEvent.layout.height })}
        />
      </View>
      {covered && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: full ? theme.bg : theme.surface1 }]}>
          {late ? <Problem text="This widget did not start. If it still does, it opens here by itself." label="Reload" onRetry={onReload} /> : <Loading label={LOADING} slow={!onLate} />}
        </View>
      )}
    </View>
  );
}

export function StoreWidgetView({ item }: { item: Extract<Item, { kind: "store" }> }) {
  const { id } = item;
  const { shown, full } = useSheet();
  const inSight = useAttended() && shown;
  const { width, height, fontScale } = useWindowDimensions();
  const { bottom } = useSafeAreaInsets();
  const path = storeWidgetManifestPath(id);
  const spec = useMemo(() => ({ kind: "doc.detail", path }) as const, [path]);
  const doc = useView(spec, inSight);
  const listed = useView(useMemo(() => ({ kind: "docs.list", prefix: path }) as const, [path]), inSight);
  const maker = widgetMaker(useView(useMemo(() => ({ kind: "doc.log", path }) as const, [path]), inSight)?.versions ?? []);
  const gone = (listed?.status === "ready" && !listed.docs.some((d) => d.path === path)) || (doc?.status === "error" && listed?.status === "ready" && !listed.docs.length);

  /** Each try loads the manifest the server has then, and the bundle that manifest names. */
  const [round, setRound] = useState(0);
  const [open, setOpen] = useState<{ round: number; manifest: WidgetManifest; code: string } | null>(null);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [title, setTitle] = useState("");
  const content = doc?.doc?.content;
  const found = useMemo(() => (doc?.doc ? read(id, content) : null), [id, doc?.doc, content]);
  const latest = useRef(found);
  latest.current = found;
  const known = found !== null;
  // A newer version waits for the person: nothing changes under the finger.
  useEffect(() => {
    const manifest = latest.current;
    if (!manifest || typeof manifest === "string") return;
    const ac = new AbortController();
    const limit = setTimeout(() => {
      ac.abort();
      setTrouble({ text: "Couldn’t load this widget: the server took too long.", retry: true });
    }, BUNDLE_MS);
    void loadBundle(manifest, ac.signal)
      .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }))
      .then((r) => {
        clearTimeout(limit);
        if (ac.signal.aborted) return;
        if (r.ok) setOpen({ round, manifest, code: r.value });
        else setTrouble({ text: `Couldn’t load this widget: ${r.error}`, retry: true });
      });
    return () => {
      clearTimeout(limit);
      ac.abort();
    };
  }, [known, round, typeof found]);

  const again = useCallback(() => {
    setTrouble(null);
    setOpen(null);
    setTitle("");
    session.hub.touch(spec, { force: true });
    setRound((n) => n + 1);
  }, [spec]);

  const manifest = open?.manifest ?? (typeof found === "object" ? found : null);
  // One made for an item (a task, a doc) cannot open by itself.
  const needs = manifest?.bindingsSchema.required?.length;
  if (needs) return <OtherView item={{ kind: "other", ref: `widget:${id}` }} />;
  const newer = !!open && isStoreManifestUpdate(open.manifest, content);
  const running = !!open && !trouble && !gone;
  // Turned, the screen is low: the header is one line, and closing is all it does.
  const low = !!full && width > height;
  const by = maker ? `Made by ${maker}` : "Widget";

  return (
    <>
      <Top
        item={item}
        icon={<Glyph icon={kindIcons.widget} size={20} color="textSecondary" />}
        title={(running && title) || manifest?.title || id}
        subtitle={full ? by : "Widget"}
        low={low}
        menu={running || trouble?.retry ? [{ label: "Reload", icon: reloadIcon, onPress: again }] : []}
      />
      {running ? (
        <>
          {newer && !low && (
            <View style={s.newer}>
              <T size="sub" color="textSecondary" style={s.grow}>
                A newer version is on the server.
              </T>
              <Soft label="Show it" onPress={again} />
            </View>
          )}
          <View style={[s.fill, { marginBottom: full ? bottom : 0 }]}>
            <Running key={`${open.round}:${fontScale}`} manifest={open.manifest} code={open.code} inSight={inSight} onTitle={setTitle} onTrouble={setTrouble} onReload={again} />
          </View>
          {!full && (
            <Foot>
              <T size="small" color="textTertiary" maxFontSizeMultiplier={2}>{`${maker ? `Made by ${maker}` : "Made"} for this server. ${readsOf(open.manifest)}`}</T>
            </Foot>
          )}
        </>
      ) : gone ? (
        <Problem text="This widget is no longer on this server." />
      ) : trouble ? (
        <Problem text={trouble.text} onRetry={trouble.retry ? again : undefined} />
      ) : typeof found === "string" ? (
        <Problem text={found} onRetry={again} />
      ) : doc?.status === "error" && !doc.doc ? (
        <Problem text={`Couldn’t load this widget: ${doc.error ?? "Not found"}`} onRetry={again} />
      ) : (
        <Loading label={LOADING} />
      )}
    </>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flexShrink: 1, flexGrow: 1 },
  newer: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, paddingBottom: 8 },
});
