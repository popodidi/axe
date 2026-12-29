/** One chat message, read only: the words of Desktop's message-view.tsx, as native views. */
import { actionIcons, controlHeight, kindIcons, radius, refIcons, type Icon } from "@axe-os/tokens";
import { attachmentsOf, flagsOf, isVoice, refsOf, type Attachment, type ChatMessage, type ResolvedRef } from "@axe-os/api-types";
import { memo, useContext, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { byteSize, inlineRefs, refView, type RefView } from "@axe-os/client-core";
import { blobTarget, Follow, leads } from "../links";
import { useTheme } from "../theme";
import type { Unsent } from "../writing";
import { Glyph } from "./glyphs";
import { Markdown } from "./markdown";
import { T } from "./text";

export const who = (p: string, me: string) => (p === me ? "You" : p.startsWith("bot:") ? p.slice(4) : p);

export function clock(at: string, now = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
}

/** A message as one line, for a reply's quote. */
export function snippet(m: ChatMessage): string {
  const f = flagsOf(m);
  if (f.deleted) return "Message deleted";
  if (m.kind === "button") return `Pressed ${f.press?.label ?? m.text}`;
  if (f.form) return `Sealed form: ${f.form.purpose}`;
  const text = m.text
    .replace(/```[\s\S]*?(```|$)/g, " code ")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/[`*_~>#|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text) return text.slice(0, 140);
  const [a] = attachmentsOf(m);
  if (!a) return "Message";
  return isVoice(a) ? f.transcript?.text?.trim() || "Voice message" : a.name;
}

/** A thing under a message: a tap opens it. */
function Row({ icon, id, name, note, to }: { icon: Icon; id?: string; name: string; note?: string; to: string | null }) {
  const follow = useContext(Follow);
  return (
    <Pressable
      accessibilityRole={to ? "button" : "text"}
      accessibilityLabel={[id, name, note].filter(Boolean).join(", ")}
      disabled={!to}
      onPress={() => to && follow(to)}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <Glyph icon={icon} />
      {!!id && (
        <T size="sub" color="textTertiary">
          {id}
        </T>
      )}
      <T size="body" numberOfLines={2} color={to ? "textPrimary" : "textTertiary"} style={s.shrink}>
        {name}
      </T>
      {!!note && (
        <T size="small" color="textTertiary">
          {note}
        </T>
      )}
    </Pressable>
  );
}

const fileNote = (a: Attachment) => byteSize(a.size ?? null);

const inText = (v: RefView) => (v.status === "found" ? [v.kind === "task" || v.kind === "run" ? v.idText : "", v.title].filter(Boolean).join(" ") : v.ref);

function Body({ m, views }: { m: ChatMessage; views: Map<string, RefView> }) {
  const known = useMemo(() => ({ refs: new Set(views.keys()), title: (ref: string) => inText(views.get(ref)!) }), [views]);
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
  if (f.form)
    return (
      <T>
        Sealed form: {f.form.purpose}
        <T color="textTertiary">{`\n${f.form.state === "open" ? "Open it on your computer to answer." : f.form.state}`}</T>
      </T>
    );
  const atts = attachmentsOf(m);
  const voice = atts.some(isVoice);
  const heard = f.transcript;
  return (
    <>
      {!!m.text.trim() && <Markdown text={m.text} known={known} />}
      {voice && (
        <T color={heard?.text?.trim() ? "textPrimary" : "textTertiary"} selectable>
          {!heard ? "Transcribing…" : heard.text?.trim() || `Transcription failed: ${heard.error ?? "no speech recognized"}`}
        </T>
      )}
      {atts.map((a) => (
        <Row key={a.sha256} icon={kindIcons.blob} name={isVoice(a) ? "Voice message" : a.name} note={fileNote(a)} to={blobTarget(a.sha256, a.name)} />
      ))}
    </>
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
};

export const Message = memo(function Message({ m, me, quoted, refs, onThread }: MessageProps) {
  const theme = useTheme();
  const own = m.sender === me;
  const f = flagsOf(m);
  const reactions = Object.values(f.reactions ?? {});
  const views = useMemo(() => new Map(refsOf(m).map((r) => [r, refView(r, refs?.[r] ?? undefined)])), [m, refs]);
  const inline = useMemo(() => inlineRefs(m.text, new Set(views.keys())), [m.text, views]);
  const thread = m.thread && m.thread.reply_count > 0 ? m.thread : null;
  return (
    <View testID={`message-${m.id}`} style={[s.message, own && s.own]}>
      {m.reply_to != null && !f.deleted && (
        <View style={s.quote}>
          <Glyph icon={actionIcons.reply} size={13} />
          <T size="small" color="textTertiary" numberOfLines={1} style={s.shrink}>
            {quoted ? `${who(quoted.sender, me)}  ${snippet(quoted)}` : "Earlier message"}
          </T>
        </View>
      )}
      {!own && (
        <View style={s.meta}>
          <T size="sub" weight="600" style={s.name}>
            {who(m.sender, me)}
          </T>
          <T size="small" color="textTertiary">
            {clock(m.at)}
            {f.edited_at && !f.deleted ? "  edited" : ""}
          </T>
        </View>
      )}
      <View accessible={own} accessibilityLabel={own ? `You, ${clock(m.at)}: ${snippet(m)}` : undefined} style={own ? [s.bubble, { backgroundColor: theme.bubbleOwn }] : s.body}>
        <Body m={m} views={views} />
      </View>
      {!f.deleted &&
        [...views.values()]
          .filter((v) => !inline.has(v.ref))
          .map((v) => (
            <Row
              key={v.ref}
              icon={(refIcons as Record<string, Icon>)[v.kind] ?? refIcons.blob}
              id={v.kind === "task" && v.status === "found" ? v.idText : undefined}
              name={v.title}
              note={[v.kind === "task" ? "" : v.idText, v.note].filter(Boolean).join(" · ")}
              to={v.status !== "missing" && leads(v.ref) ? v.ref : null}
            />
          ))}
      {reactions.length > 0 && !f.deleted && <T size="sub">{reactions.join(" ")}</T>}
      {thread && onThread && (
        <Pressable accessibilityRole="button" onPress={() => onThread(thread.chat_id)} style={({ pressed }) => [s.thread, pressed && s.pressed]}>
          <Glyph icon={kindIcons.thread} />
          <T size="body" weight="500" color="textSecondary">
            {thread.reply_count} {thread.reply_count === 1 ? "reply" : "replies"}
          </T>
          {thread.last_at && (
            <T size="sub" color="textTertiary">
              {clock(thread.last_at)}
            </T>
          )}
        </Pressable>
      )}
    </View>
  );
});

/** An answer usually takes less than this: no word that flashes up and goes. */
const SLOW_MS = 700;

/** One's own message on its way, or not sent. */
export const Pending = memo(function Pending({ u, onRetry, onEdit }: { u: Unsent; onRetry: (key: string) => void; onEdit: (key: string) => void }) {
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
  return (
    <View testID="pending" style={[s.message, s.own]}>
      <View accessible accessibilityLabel={`You, ${failed ? "not sent" : "sending"}: ${u.text}`} style={[s.bubble, { backgroundColor: theme.bubbleOwn }, s.waiting]}>
        <Markdown text={u.text} />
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
  message: { paddingVertical: 10, gap: 6, alignItems: "stretch" },
  own: { alignItems: "flex-end" },
  bubble: { maxWidth: "86%", borderRadius: radius.xl, paddingHorizontal: 16, paddingVertical: 10, gap: 6 },
  body: { gap: 8 },
  meta: { flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" },
  name: { fontSize: 16, lineHeight: 21 },
  waiting: { opacity: 0.6 },
  failed: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", columnGap: 4, maxWidth: "100%" },
  try: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, paddingHorizontal: 8, alignItems: "center", justifyContent: "center" },
  quote: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "86%" },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: controlHeight.touch, maxWidth: "100%" },
  thread: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: controlHeight.touch },
  shrink: { flexShrink: 1 },
  italic: { fontStyle: "italic" },
  pressed: { opacity: 0.6 },
});
