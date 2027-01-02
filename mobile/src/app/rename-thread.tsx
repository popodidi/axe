/** Edit the title itself. The name shown for a thread with no title stays out of the box. */
import { threadTitleProblem } from "@axe-os/api-types";
import { actionIcons } from "@axe-os/tokens";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet } from "react-native";
import { back } from "../back";
import { act, useSignedIn } from "../hooks";
import { SheetFrame } from "../item/frame";
import { SheetContext, Top } from "../item/sheet";
import { DETENTS } from "../sheet-size";
import { GUTTER } from "../theme";
import { Field } from "../ui/field";
import { Glyph } from "../ui/glyphs";
import { Action } from "../ui/parts";

const sheet = { shown: true, close: back };

export default function RenameThread() {
  const { id, title } = useLocalSearchParams<{ id: string; title?: string }>();
  const [draft, setDraft] = useState(title ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const navigation = useNavigation();
  const signedIn = useSignedIn(() => router.replace("/"));
  if (!signedIn) return null;

  const problem = threadTitleProblem(draft);
  const disabled = busy || !!problem || draft.trim() === title;
  const save = async () => {
    if (disabled) return;
    setBusy(true);
    const r = await act({ type: "updateChat", chatId: Number(id), body: { title: draft.trim() } });
    if (!navigation.isFocused()) return;
    if (r.ok) return back();
    setBusy(false);
    setFailed(r.error || "Could not rename thread");
  };
  return (
    <SheetContext.Provider value={sheet}>
      <SheetFrame detents={DETENTS}>
        <Top icon={<Glyph icon={actionIcons.rename} size={20} />} title="Rename thread" />
        <KeyboardAvoidingView behavior="padding" enabled={Platform.OS === "ios"} style={s.fill}>
          <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={s.form}>
            <Field
              testID="thread-title"
              label="Title"
              value={draft}
              autoFocus
              selectTextOnFocus
              editable={!busy}
              returnKeyType="done"
              onSubmitEditing={() => void save()}
              onChangeText={(text) => {
                setDraft(text);
                setFailed("");
              }}
              problem={failed || (draft ? problem : null)}
            />
            <Action label={busy ? "Saving…" : "Save"} disabled={disabled} onPress={() => void save()} />
          </ScrollView>
        </KeyboardAvoidingView>
      </SheetFrame>
    </SheetContext.Provider>
  );
}

const s = StyleSheet.create({ fill: { flex: 1 }, form: { padding: GUTTER, gap: 20 } });
