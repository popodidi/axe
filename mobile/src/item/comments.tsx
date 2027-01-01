/** Threads on the version being read. The server places each quote again on that version. */
import type { CommentAnchor, DocBody, DocComment } from "@axe-os/api-types";
import { fullDate } from "@axe-os/client-core";
import { authorLabel, commentVerbs, placementNote } from "@axe-os/client-core/doc-comments";
import { controlHeight } from "@axe-os/tokens";
import { useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSession, useView } from "../hooks";
import { session } from "../session";
import { GUTTER, useTheme } from "../theme";
import { Field } from "../ui/field";
import { Markdown } from "../ui/markdown";
import { Action } from "../ui/parts";
import { T } from "../ui/text";
import type { Passages } from "./passages";
import { missingOf, Rows, useSheet } from "./sheet";

export function LinkButton({ label, onPress, disabled, danger }: { label: string; onPress: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [s.link, pressed && s.pressed]}>
      <T size="sub" weight="600" maxFontSizeMultiplier={2} color={disabled ? "textTertiary" : danger ? "statusDanger" : "textPrimary"}>{label}</T>
    </Pressable>
  );
}

type Draft = { version: string; anchor?: CommentAnchor; reply?: DocComment };

export function Comments({ doc, index, jump }: { doc: DocBody; index: Passages; jump: (block: number) => void }) {
  const { path, version } = doc;
  const { shown } = useSheet();
  const { conn } = useSession();
  const theme = useTheme();
  const spec = { kind: "doc.comments", path, version } as const;
  const view = useView(spec, shown);
  const [picking, pick] = useState(false);
  const [draft, compose] = useState<Draft | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const disabled = busy || conn.status !== "connected";

  const finish = () => {
    compose(null);
    setText("");
    setProblem(null);
  };
  const write = async (change: Parameters<typeof session.comment>[0]) => {
    if (disabled) return;
    setBusy(true);
    const why = await session.comment(change);
    setBusy(false);
    if (why) {
      if (draft) setProblem(why);
      else Alert.alert("Unable to change this comment", why);
    } else finish();
  };
  const remove = (id: number, reply?: number) => {
    Alert.alert(reply ? "Delete this reply?" : "Delete this comment?",
      reply ? "This cannot be undone." : "This also removes its replies. This cannot be undone.", [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => void write({ op: "delete", id, reply }) },
      ]);
  };

  if (draft) {
    const send = () => {
      const body = text.trim();
      if (body) void write(draft.reply ? { op: "reply", id: draft.reply.id, body } : { op: "add", path, version: draft.version, anchor: draft.anchor, body });
    };
    const quote = draft.reply?.body ?? draft.anchor?.quote;
    return (
      <ScrollView automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={s.form}>
        {!!quote && <T size="sub" color="textSecondary" numberOfLines={3}>{quote}</T>}
        <Field label={draft.reply ? "Your reply" : "Your comment"} autoFocus multiline autoCapitalize="sentences" editable={!busy}
          value={text} onChangeText={setText} problem={problem} style={s.input} />
        <Action label={busy ? "Sending…" : "Send"} disabled={disabled || !text.trim()} onPress={send} />
        <LinkButton label="Cancel" disabled={busy} onPress={finish} />
      </ScrollView>
    );
  }

  if (picking) return (
    <Rows
      ListHeaderComponent={<LinkButton label="Cancel" onPress={() => pick(false)} />}
      rows={index.parts.filter((p) => p.end > p.start).map((p) => ({
        key: String(p.index),
        el: () => (
          <Pressable accessibilityRole="button" style={({ pressed }) => [s.link, pressed && s.pressed]}
            onPress={() => { pick(false); compose({ version, anchor: index.anchor(p.index) }); }}>
            <T weight={p.depth ? "600" : "400"}>{p.text}</T>
          </Pressable>
        ),
      }))}
    />
  );

  const threads = view?.comments?.comments;
  const missing = missingOf(view, !!threads, "Loading comments…", "Unable to load comments", spec);
  if (missing || !threads) return missing;

  const thread = (c: DocComment) => {
    const at = index.locate(c);
    const quote = c.anchor.quote ?? c.anchor.section?.text;
    const resolved = c.state === "resolved";
    const note = placementNote(c);
    return (
      <View style={[s.thread, { borderColor: theme.borderColor }]}>
        <T size="sub" color="textSecondary">{authorLabel(c.author)} · {fullDate(c.created_at)}{resolved ? " · Resolved" : ""}</T>
        {!!quote && (
          <Pressable accessibilityRole={at === undefined ? undefined : "button"} disabled={at === undefined}
            accessibilityLabel={at === undefined ? quote : `Show in document: ${quote}`}
            onPress={() => at !== undefined && jump(at)} style={({ pressed }) => [s.quote, { borderColor: theme.borderControlColor }, pressed && s.pressed]}>
            <T color="textSecondary" style={at !== undefined && s.underline}>{quote}</T>
          </Pressable>
        )}
        {!!note && <T size="sub" color="textSecondary">{note}</T>}
        <Markdown text={c.body} />
        {c.replies?.map((r) => r.kind === "reply" ? (
          <View key={r.id} style={s.reply}>
            <T size="sub" color="textSecondary">{authorLabel(r.author)} · {fullDate(r.created_at)}</T>
            <Markdown text={r.body} />
            <LinkButton label="Delete reply" danger disabled={disabled} onPress={() => remove(c.id, r.id)} />
          </View>
        ) : <T key={r.id} size="sub" color="textTertiary">{authorLabel(r.author)} {commentVerbs[r.kind] ?? r.kind}{r.body ? `: ${r.body}` : ""} · {fullDate(r.created_at)}</T>)}
        <View style={s.actions}>
          <LinkButton label="Reply" disabled={disabled} onPress={() => compose({ version, reply: c })} />
          <LinkButton label={resolved ? "Reopen" : "Resolve"} disabled={disabled} onPress={() => void write({ op: resolved ? "reopen" : "resolve", id: c.id })} />
          <LinkButton label="Delete" danger disabled={disabled} onPress={() => remove(c.id)} />
        </View>
      </View>
    );
  };

  return (
    <Rows
      ListHeaderComponent={
        <View style={s.actions}>
          <LinkButton label="New comment" disabled={disabled} onPress={() => compose({ version })} />
          {!!index.parts.length && /\.(md|markdown)$/i.test(path) && <LinkButton label="Choose a passage" disabled={disabled} onPress={() => pick(true)} />}
        </View>
      }
      ListEmptyComponent={<T color="textSecondary">No comments yet.</T>}
      rows={threads.map((c) => ({ key: String(c.id), el: () => thread(c) }))}
    />
  );
}

const s = StyleSheet.create({
  actions: { flexDirection: "row", columnGap: 20, flexWrap: "wrap" },
  link: { minWidth: controlHeight.touch, minHeight: controlHeight.touch, alignSelf: "flex-start", justifyContent: "center" },
  thread: { gap: 10, paddingTop: 16, borderTopWidth: StyleSheet.hairlineWidth },
  quote: { minHeight: controlHeight.touch, borderLeftWidth: 2, paddingLeft: 12, justifyContent: "center" },
  reply: { marginLeft: 16, gap: 6 },
  underline: { textDecorationLine: "underline" },
  pressed: { opacity: 0.6 },
  form: { gap: 12, padding: GUTTER },
  input: { minHeight: 92, maxHeight: 180, textAlignVertical: "top" },
});
