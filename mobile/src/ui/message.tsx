/** One chat message: the words of Desktop's message-view.tsx, as native views. */
import { actionIcons, controlHeight, kindIcons, radius, refIcons, type Icon } from "@axe-os/tokens";
import { attachmentsOf, flagsOf, formLinksIn, isVoice, refsOf, type Attachment, type ChatMessage, type ResolvedRef } from "@axe-os/api-types";
import { byteSize, decisionOn, hasRefDot, hasReplies, inlineRefs, pluralReplies, quoteOf, refGlyphName, refView, snippetOf, splitAttachments, who, type Decision, type RefTone, type RefView } from "@axe-os/client-core";
import { memo, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, useWindowDimensions, View, type GestureResponderEvent } from "react-native";
import { uriOf } from "../attachments";
import { usePress } from "../hooks";
import { blobTarget, Follow, Hold, leads } from "../links";
import { session } from "../session";
import { useTheme, type Theme } from "../theme";
import type { Unsent } from "../writing";
import { Dot, Glyph, Mark, useScale } from "./glyphs";
import { FormCard } from "./form-card";
import { Markdown } from "./markdown";
import { Pictures } from "./pictures";
import { MONO, T } from "./text";

export function clock(at: string, now = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
}

/** A thing under a message: a tap opens it. */
function Row({ icon, id, name, note, to, file = false }: { icon: Icon; id?: string; name: string; note?: string; to: string | null; file?: boolean }) {
  const follow = useContext(Follow);
  const hold = useContext(Hold);
  // Beside a large name the note would leave it no room.
  const under = useWindowDimensions().fontScale >= 1.6;
  return (
    <Pressable
      accessibilityRole={to ? "button" : "text"}
      accessibilityLabel={[id, name, note].filter(Boolean).join(", ")}
      disabled={!to}
      onPress={() => to && follow(to)}
      delayLongPress={350}
      onLongPress={hold}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <Glyph icon={icon} />
      {!!id && (
        <T size="sub" color="textTertiary">
          {id}
        </T>
      )}
      <View style={under ? s.under : s.beside}>
        <T size="body" numberOfLines={file ? 1 : 2} ellipsizeMode={file ? "middle" : "tail"} color={to ? "textPrimary" : "textTertiary"} style={s.shrink}>
          {name}
        </T>
        {!!note && (
          <T size="small" color="textTertiary">
            {note}
          </T>
        )}
      </View>
    </Pressable>
  );
}

const fileNote = (a: Attachment) => byteSize(a.size ?? null);

const TONE_COLOR: Record<RefTone, keyof Theme> = {
  info: "statusInfo",
  success: "statusSuccess",
  warning: "statusWarning",
  danger: "statusDanger",
  muted: "idle",
};

const statusOf = (v: RefView) => (v.kind === "task" ? v.note || v.description : v.note);

const pillLabel = (v: RefView) => {
  if (v.status === "loading") return v.ref;
  if (v.status === "missing") return [v.ref, v.note].filter(Boolean).join(", ");
  return [v.idText, v.title, statusOf(v)].filter(Boolean).join(", ");
};

const PILL_HIT = { top: 8, bottom: 8 } as const;
const MAX_PILLS = 4;

/** A compact single-line ref pill under a message, matching Desktop's RefChip. */
function RefPill({ v }: { v: RefView }) {
  const theme = useTheme();
  const scale = useScale();
  const follow = useContext(Follow);
  const hold = useContext(Hold);
  const missing = v.status === "missing";
  const loading = v.status === "loading";
  const to = !missing && leads(v.ref) ? v.ref : null;
  const noteColor: keyof Theme = v.tone && v.tone !== "muted" ? TONE_COLOR[v.tone] : "textTertiary";
  const glyph = (refIcons as Record<string, Icon>)[refGlyphName(v)] ?? refIcons.blob;
  const minHeight = Math.round(28 * scale);
  return (
    <Pressable
      testID={`ref-pill-${v.ref}`}
      accessibilityRole={to ? "button" : "text"}
      accessibilityLabel={pillLabel(v)}
      accessibilityState={to ? undefined : { disabled: true }}
      hitSlop={PILL_HIT}
      onPress={to ? () => follow(to) : undefined}
      delayLongPress={350}
      onLongPress={hold}
      style={({ pressed }) => [
        s.pill,
        { minHeight, backgroundColor: pressed && to ? theme.surface3 : theme.surface2, borderColor: theme.borderColor },
        missing && s.pillDashed,
        pressed && to && s.pressed,
      ]}
    >
      {hasRefDot(v) ? (
        <Dot testID={`ref-dot-${v.ref}`} color={TONE_COLOR[v.tone!]} size={8} />
      ) : loading ? (
        <Dot testID={`ref-dot-${v.ref}`} color="idle" size={8} />
      ) : (
        <Glyph icon={glyph} size={14} color="textSecondary" />
      )}
      {loading || missing ? (
        <>
          <T size="small" color="textSecondary" numberOfLines={1} ellipsizeMode="middle" style={[s.shrink, loading && s.mono]}>
            {v.ref}
          </T>
          {missing && !!v.note && (
            <T size="small" color="textTertiary" numberOfLines={1} style={s.noShrink}>
              {v.note}
            </T>
          )}
        </>
      ) : (
        <>
          {!!v.idText && (
            <T size="small" color="textTertiary" numberOfLines={1} style={[s.mono, s.noShrink]}>
              {v.idText}
            </T>
          )}
          <T size="sub" color="textPrimary" numberOfLines={1} ellipsizeMode="tail" style={s.shrink}>
            {v.title}
          </T>
          {!!v.note && (
            <T size="small" color={noteColor} numberOfLines={1} style={s.noShrink}>
              {v.note}
            </T>
          )}
        </>
      )}
    </Pressable>
  );
}

/** A wrapping dock of compact ref pills, collapsing past 5 with "+N more" / "Show less". */
function RefDock({ views, own }: { views: RefView[]; own: boolean }) {
  const theme = useTheme();
  const scale = useScale();
  const [all, setAll] = useState(false);
  if (!views.length) return null;
  // "+1 more" would take a pill's place: show it instead.
  const overflow = views.length > MAX_PILLS + 1;
  const shown = overflow && !all ? views.slice(0, MAX_PILLS) : views;
  const minHeight = Math.round(28 * scale);
  return (
    <View style={[s.pills, own && s.pillsOwn]}>
      {shown.map((v) => (
        <RefPill key={v.ref} v={v} />
      ))}
      {overflow && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: all }}
          hitSlop={PILL_HIT}
          onPress={() => setAll((x) => !x)}
          style={({ pressed }) => [
            s.pill,
            s.pillDashed,
            { minHeight, borderColor: theme.borderColor, backgroundColor: pressed ? theme.surface2 : "transparent" },
            pressed && s.pressed,
          ]}
        >
          <T size="small" color="textSecondary" numberOfLines={1}>
            {all ? "Show less" : `+${views.length - MAX_PILLS} more`}
          </T>
        </Pressable>
      )}
    </View>
  );
}

const inText = (v: RefView) => (v.status === "found" ? [v.kind === "task" || v.kind === "run" ? v.idText : "", v.title].filter(Boolean).join(" ") : v.ref);

function Body({ m, views, own, locked }: { locked: boolean; m: ChatMessage; views: Map<string, RefView>; own: boolean }) {
  const known = useMemo(
    () => ({
      refs: new Set(views.keys()),
      title: (ref: string) => inText(views.get(ref)!),
      dot: (ref: string) => {
        const v = views.get(ref);
        return v && hasRefDot(v) ? TONE_COLOR[v.tone!] : null;
      },
      status: (ref: string) => {
        const v = views.get(ref);
        return v && hasRefDot(v) ? statusOf(v) : "";
      },
    }),
    [views],
  );
  const f = flagsOf(m);
  if (f.deleted)
    return (
      <T color="textTertiary" style={s.italic}>
        Message deleted
      </T>
    );
  if (m.kind === "button")
    return (
      <T>
        Pressed <T weight="600">{f.press?.label ?? m.text}</T>
      </T>
    );
  if (f.form) return <FormCard key={f.form.id + f.form.link} card={f.form} readOnly={locked} />;
  const links = formLinksIn(m.text).slice(0, 3);
  const text = links.reduce((rest, link) => rest.replace(link, ""), m.text);
  const atts = attachmentsOf(m);
  const { images, files } = splitAttachments(atts);
  const voice = files.some(isVoice);
  const heard = f.transcript;
  return (
    <>
      {!!text.trim() && <Markdown text={text} known={known} selectable={false} />}
      {links.map((link, i) => <FormCard key={link + i} card={{ id: "", link, purpose: "", state: "open", expires: "" }} readOnly={locked} />)}
      {images.length > 0 && <Pictures own={own} items={images.map((a, i) => ({ key: `${a.sha256} ${i}`, name: a.name, sha256: a.sha256 }))} />}
      {voice && (
        <T color={heard?.text?.trim() ? "textPrimary" : "textTertiary"}>
          {!heard ? "Transcribing…" : heard.text?.trim() || `Transcription failed: ${heard.error ?? "no speech recognized"}`}
        </T>
      )}
      {files.map((a, i) => (
        <Row key={`${a.sha256} ${i}`} icon={kindIcons.blob} name={isVoice(a) ? "Voice message" : a.name} note={fileNote(a)} to={blobTarget(a.sha256, a.name)} file={!isVoice(a)} />
      ))}
    </>
  );
}

/** A reply's quote: a smaller, dimmer bubble above it. */
function Quote({ name, text, own, onPress }: { name: string; text: string; own: boolean; onPress?: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      testID="quote"
      accessibilityRole="button"
      accessibilityLabel={name ? `Reply to ${name}: ${text}. Show the original` : "Reply to an earlier message. Show the original"}
      disabled={!onPress}
      onPress={onPress}
      hitSlop={{ top: 8, bottom: 4 }}
      style={({ pressed }) => [s.quote, own && s.quoteOwn, { backgroundColor: theme.surface2 }, pressed && s.pressed]}
    >
      <Glyph icon={actionIcons.reply} size={13} />
      <T size="small" color="textTertiary" numberOfLines={1} style={s.shrink}>
        {!!name && (
          <T size="small" weight="600" color="textSecondary">
            {name}
            {"  "}
          </T>
        )}
        {text}
      </T>
    </Pressable>
  );
}

/** A bot's buttons, as Desktop's: the first one solid; after a press a check on the chosen one, and none can be pressed. */
function Buttons({ m, locked, last }: { m: ChatMessage; locked: boolean; last?: Decision }) {
  const theme = useTheme();
  const large = useWindowDimensions().fontScale > 1.4;
  const press = usePress(m);
  const buttons = flagsOf(m).buttons ?? [];
  if (!buttons.length) return null;
  const recorded = decisionOn(m, last);
  const chosen = recorded ? { state: "done" as const, data: recorded.data } : press?.state === "failed" ? undefined : press;
  const off = locked || !!chosen;
  return (
    <View accessibilityLabel="Bot actions" style={[s.buttons, large && s.stacked]}>
      {buttons.map(([label, data], i) => {
        const mine = chosen?.data === data;
        const busy = mine && chosen.state === "pending";
        const first = i === 0 && !off;
        return (
          <Pressable
            key={data}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ disabled: off, selected: mine, busy }}
            disabled={off}
            onPress={() => void session.presses.press(m, data, last)}
            style={({ pressed }) => [s.button, { backgroundColor: first ? theme.actionBg : mine ? theme.surface3 : off ? theme.surface2 : theme.surface3 }, pressed && s.pressed]}
          >
            {busy ? <ActivityIndicator size="small" color={theme.textPrimary} /> : mine && <Glyph icon={actionIcons.check} color="textPrimary" size={16} />}
            <T size="row" weight="600" color={first ? "actionFg" : mine || !off ? "textPrimary" : "textTertiary"} style={s.shrink}>
              {label}
            </T>
          </Pressable>
        );
      })}
      {!chosen && press?.state === "failed" && (
        <T size="sub" color="statusDanger" accessibilityRole="alert" style={s.problem}>
          {press.error}
        </T>
      )}
    </View>
  );
}

export type MessageProps = {
  m: ChatMessage;
  me: string;
  /** The message it answers, when loaded. */
  quoted?: ChatMessage;
  refs?: Record<string, ResolvedRef | null | undefined>;
  /** Opens the message's thread. */
  onThread?: (chatId: number) => void;
  /** A bot works in its thread. */
  busy?: boolean;
  /** The chat takes no writing: its reader only reads, or it is archived. */
  locked: boolean;
  /** The last press of its buttons, from here or anywhere. */
  last?: Decision;
  /** Briefly marked: a jump landed here. */
  flash?: boolean;
  /** Why the last thing done with it failed. */
  problem?: string;
  /** Held: opens its actions at this height of the screen. */
  onHold: (m: ChatMessage, y: number) => void;
  onQuoted?: (id: number) => void;
  onReact: (m: ChatMessage, emoji: string) => void;
};

const ACTIONS = [{ name: "longpress", label: "Message actions" }];

export const Message = memo(function Message({ m, me, quoted, refs, onThread, busy = false, locked, last, flash = false, problem, onHold, onQuoted, onReact }: MessageProps) {
  const theme = useTheme();
  const own = m.sender === me;
  const f = flagsOf(m);
  const views = useMemo(() => new Map(refsOf(m).map((r) => [r, refView(r, refs?.[r] ?? undefined)])), [m, refs]);
  const inline = useMemo(() => inlineRefs(m.text, new Set(views.keys())), [m.text, views]);
  const counts = new Map<string, number>();
  for (const e of Object.values(f.reactions ?? {})) counts.set(e, (counts.get(e) ?? 0) + 1);
  const thread = hasReplies(m) ? m.thread! : null;
  const to = m.reply_to;
  const quote = quoteOf(quoted, me);
  const held = { accessibilityActions: ACTIONS, onAccessibilityAction: () => onHold(m, 200) };
  const hold = useCallback((e: GestureResponderEvent) => onHold(m, e.nativeEvent.pageY), [m, onHold]);
  return (
    <Hold.Provider value={hold}>
      <Pressable
        testID={`message-${m.id}`}
        accessible={false}
        delayLongPress={350}
        onLongPress={f.deleted ? undefined : hold}
        style={[s.message, own && s.own, flash && { backgroundColor: theme.surface2 }]}
      >
        {to != null && !f.deleted && <Quote name={quote.name} text={quote.text} own={own} onPress={onQuoted && (() => onQuoted(to))} />}
        {!own && (
          <View style={s.meta} accessible {...held}>
            <T size="sub" weight="600" style={s.name}>
              {who(m.sender, me)}
            </T>
            <T size="small" color="textTertiary">
              {clock(m.at)}
              {f.edited_at && !f.deleted ? "  edited" : ""}
            </T>
          </View>
        )}
        <View accessible={own && !f.form && !formLinksIn(m.text).length && !attachmentsOf(m).length} accessibilityLabel={own && !attachmentsOf(m).length ? `You, ${clock(m.at)}: ${snippetOf(m)}` : undefined} {...(own ? held : {})} style={own ? [s.bubble, { backgroundColor: theme.bubbleOwn }] : s.body}>
          <Body locked={locked} m={m} views={views} own={own} />
        </View>
        {own && f.edited_at && !f.deleted && (
          <T size="small" color="textTertiary">
            edited
          </T>
        )}
        {!f.deleted && <RefDock views={[...views.values()].filter((v) => !inline.has(v.ref))} own={own} />}
        {!f.deleted && <Buttons m={m} locked={locked} last={last} />}
        {counts.size > 0 && !f.deleted && (
          <View style={s.reactions}>
            {[...counts].map(([emoji, n]) => {
              const mine = f.reactions?.[me] === emoji;
              return (
                <Pressable
                  key={emoji}
                  accessibilityRole="button"
                  accessibilityLabel={`${emoji} ${n}`}
                  accessibilityState={{ selected: mine, disabled: locked }}
                  disabled={locked}
                  hitSlop={8}
                  onPress={() => onReact(m, mine ? "" : emoji)}
                  style={({ pressed }) => [s.reaction, { backgroundColor: mine ? theme.surface3 : theme.surface2 }, pressed && s.pressed]}
                >
                  <T size="sub" color="textSecondary">
                    {emoji} {n}
                  </T>
                </Pressable>
              );
            })}
          </View>
        )}
        {!!problem && (
          <T size="sub" color="statusDanger" accessibilityRole="alert">
            {problem}
          </T>
        )}
        {thread && onThread && (
          <Pressable accessibilityRole="button" onPress={() => onThread(thread.chat_id)} style={({ pressed }) => [s.thread, pressed && s.pressed]}>
            <Glyph icon={kindIcons.thread} />
            <T size="body" weight="500" color="textSecondary">
              {pluralReplies(thread.reply_count)}
            </T>
            {thread.last_at && (
              <T size="sub" color="textTertiary">
                {clock(thread.last_at)}
              </T>
            )}
            {thread.unread > 0 && <Dot color="accentBlue" size={7} />}
            {busy && <Mark working />}
          </Pressable>
        )}
      </Pressable>
    </Hold.Provider>
  );
});

/** An answer usually takes less than this: no word that flashes up and goes. */
const SLOW_MS = 700;

/** One's own message on its way, or not sent. */
export const Pending = memo(function Pending({ u, me, onRetry, onEdit }: { u: Unsent; me: string; onRetry: (key: string) => void; onEdit: (key: string) => void }) {
  const theme = useTheme();
  const failed = u.state === "failed";
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (failed) return;
    const t = setTimeout(() => setSlow(true), SLOW_MS);
    return () => {
      clearTimeout(t);
      setSlow(false);
    };
  }, [failed]);
  const button = (label: string, press: (key: string) => void) => (
    <Pressable accessibilityRole="button" onPress={() => press(u.key)} style={({ pressed }) => [s.try, pressed && s.pressed]}>
      <T size="sub" weight="600">
        {label}
      </T>
    </Pressable>
  );
  const { images, files } = splitAttachments(u.files ?? []);
  return (
    <View testID="pending" style={[s.message, s.own]}>
      {u.reply && <Quote name={who(u.reply.sender, me)} text={u.reply.text} own />}
      <View accessible accessibilityLabel={`You, ${failed ? "not sent" : "sending"}: ${[u.text.trim(), ...(u.files ?? []).map((f) => f.name)].filter(Boolean).join(", ")}`} style={[s.bubble, { backgroundColor: theme.bubbleOwn }, s.waiting]}>
        {!!u.text.trim() && <Markdown text={u.text} />}
        {images.length > 0 && <Pictures own items={images.map((f) => ({ key: f.id, name: f.name, uri: uriOf(f) }))} />}
        {files.map((f) => <Row key={f.id} icon={kindIcons.blob} name={f.name} note={byteSize(f.size) ?? undefined} to={null} file />)}
      </View>
      {failed ? (
        <View style={s.failed}>
          <T size="small" color="statusDanger" accessibilityRole="alert" style={s.shrink}>
            {u.error ? `Not sent: ${u.error}` : "Not sent"}
          </T>
          {button("Edit", onEdit)}
          {button("Retry", onRetry)}
        </View>
      ) : (
        slow && (
          <T size="small" color="textTertiary">
            Sending…
          </T>
        )
      )}
    </View>
  );
});

const s = StyleSheet.create({
  message: { paddingVertical: 10, gap: 6, alignItems: "stretch", borderRadius: radius.lg },
  own: { alignItems: "flex-end" },
  bubble: { maxWidth: "86%", borderRadius: radius.xl, paddingHorizontal: 16, paddingVertical: 10, gap: 6 },
  body: { gap: 8 },
  meta: { flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" },
  name: { fontSize: 16, lineHeight: 21 },
  waiting: { opacity: 0.6 },
  failed: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", columnGap: 4, maxWidth: "100%" },
  try: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, paddingHorizontal: 8, alignItems: "center", justifyContent: "center" },
  quote: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "86%", alignSelf: "flex-start", borderRadius: radius.lg, paddingHorizontal: 12, paddingVertical: 5 },
  quoteOwn: { alignSelf: "flex-end" },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 10, paddingTop: 6 },
  stacked: { flexDirection: "column", flexWrap: "nowrap" },
  button: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, minHeight: controlHeight.touch, maxWidth: "100%", borderRadius: radius.lg, paddingHorizontal: 18, paddingVertical: 9 },
  problem: { flexBasis: "100%" },
  reactions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  reaction: { borderRadius: 16, minHeight: 30, minWidth: controlHeight.touch, alignItems: "center", justifyContent: "center", paddingHorizontal: 10 },
  beside: { flexDirection: "row", alignItems: "center", gap: 12, flexShrink: 1, minWidth: 0 },
  under: { flexShrink: 1, minWidth: 0 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: controlHeight.touch, maxWidth: "100%" },
  pills: { flexDirection: "row", flexWrap: "wrap", gap: 6, maxWidth: "100%", justifyContent: "flex-start" },
  pillsOwn: { justifyContent: "flex-end" },
  pill: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", alignSelf: "flex-start", borderRadius: radius.pill, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 4 },
  pillDashed: { borderStyle: "dashed" },
  mono: { fontFamily: MONO },
  noShrink: { flexShrink: 0 },
  thread: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: controlHeight.touch },
  shrink: { flexShrink: 1, minWidth: 0 },
  italic: { fontStyle: "italic" },
  pressed: { opacity: 0.6 },
});
