import { typedProblem, type Field as SpecField } from "@axe-os/client-core/sealing";
import { File } from "expo-file-system";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState, KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from "react-native";
import { nameOf, PasteView, privateSheet } from "../../modules/attach";
import { back } from "../back";
import type { Answer } from "../forms";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { SheetFrame } from "../item/frame";
import { SheetContext, Top } from "../item/sheet";
import { session } from "../session";
import { PINS_DETENTS } from "../sheet-size";
import { GUTTER, useTheme } from "../theme";
import { Field } from "../ui/field";
import { Action, Soft } from "../ui/parts";
import { T } from "../ui/text";

function Entry({ answer, field: f, captured }: { captured: boolean; answer: Answer; field: SpecField }) {
  const theme = useTheme();
  const [revealed, show] = useState(false);
  const shown = revealed && !captured;
  useEffect(() => {
    if (captured) show(false);
  }, [captured]);
  const [failed, fail] = useState(false);
  const value = answer.values[f.name];
  const label = (f.label || f.name) + (f.required ? "" : " (optional)");
  const problem = typedProblem(f, value);
  const set = (text: string) => answer.set(f.name, text);
  useEffect(() => {
    if (problem) AccessibilityInfo.announceForAccessibility(problem);
  }, [problem]);
  if (f.type === "choice")
    return (
      <View accessibilityRole="radiogroup">
        <T weight="500">{label}</T>
        {f.choices?.map((c) => (
          <Pressable
            key={c}
            accessibilityRole="radio"
            accessibilityLabel={c}
            accessibilityState={{ checked: value === c, disabled: answer.busy || answer.uncertain }}
            disabled={answer.busy || answer.uncertain}
            onPress={() => set(value === c && !f.required ? "" : c)}
            style={{ flexDirection: "row", alignItems: "center", minHeight: 44, gap: 10 }}
          >
            <View
              testID="radio-ring"
              style={{
                width: 22,
                height: 22,
                borderRadius: 11,
                borderWidth: 2,
                borderColor: value === c ? theme.accentBlue : theme.textSecondary,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {value === c && <View testID="radio-dot" style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: theme.accentBlue }} />}
            </View>
            <T style={{ flexShrink: 1 }}>{c}</T>
          </Pressable>
        ))}
      </View>
    );
  if (f.type === "file") {
    const file = typeof value === "object" ? value : undefined;
    const pick = async () => {
      fail(false);
      try {
        const r = await File.pickFileAsync({ multipleFiles: false });
        if (r.canceled) return;
        const picked = r.result;
        try {
          const name = await nameOf(picked);
          const size = picked.size;
          // Keep only bytes, never a path into a provider or an app cache.
          const bytes = size > (f.max ?? 2048) ? new ArrayBuffer(0) : await picked.arrayBuffer();
          answer.set(f.name, { name, size: Math.max(size, bytes.byteLength), arrayBuffer: async () => bytes });
        } finally {
          if (Platform.OS === "ios") picked.delete();
        }
      } catch {
        fail(true);
      }
    };
    return (
      <View style={{ gap: 8 }}>
        <T weight="500">{label}</T>
        <T color="textSecondary" size="sub">
          {file && file.name + " · "}
          {f.max ?? 2048} bytes maximum
        </T>
        <Soft label={file ? "Replace file" : "Choose file"} disabled={answer.busy || answer.uncertain} onPress={pick} />
        {file && <Soft label="Remove file" disabled={answer.busy || answer.uncertain} onPress={() => set("")} />}
        {(failed || problem) && (
          <T accessibilityRole="alert" color="statusDanger">
            {failed ? "Could not read or remove the temporary file." : problem}
          </T>
        )}
      </View>
    );
  }
  const secret = f.type === "secret";
  const code = f.type === "code";
  return (
    <Field
      testID={"form-" + f.name}
      label={label}
      value={typeof value === "string" ? value : ""}
      onChangeText={set}
      editable={!answer.busy && !answer.uncertain}
      secureTextEntry={secret && !shown}
      accessibilityValue={secret && !shown ? { text: "Hidden" } : undefined}
      autoComplete={code ? "one-time-code" : "off"}
      textContentType={code ? "oneTimeCode" : "none"}
      importantForAutofill={code ? "yes" : "no"}
      keyboardType={code && f.check?.chars === "digits" ? "number-pad" : "default"}
      multiline={f.type === "text"}
      style={f.type === "text" ? { minHeight: 88, textAlignVertical: "top" } : undefined}
      problem={problem}
      trailing={
        secret && (
          <Pressable
            accessibilityRole="button"
            disabled={captured}
            onPress={() => show(!shown)}
            style={{ minHeight: 44, minWidth: 44, paddingHorizontal: 14, justifyContent: "center" }}
          >
            <T color={captured ? "textSecondary" : "accentBlue"}>{shown ? "Hide" : "Show"}</T>
          </Pressable>
        )
      }
    />
  );
}

export function Contents({ answer, captured = false }: { answer: Answer; captured?: boolean }) {
  useSyncExternalStore(answer.subscribe, answer.snapshot);
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setActive(s === "active"));
    return () => sub.remove();
  }, []);
  const { spec, fingerprint } = answer.opened;
  if (!active) return null;
  if (answer.state !== "open")
    return (
      <View style={{ padding: GUTTER, gap: 20 }}>
        <T accessibilityRole="alert">{answer.state === "delivered" ? "✓ Delivered" : answer.state === "submitted" ? "Sent · held until the node reconnects" : "Expired"}</T>
        <Action label="Done" onPress={back} />
      </View>
    );
  return (
    <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={{ padding: GUTTER, paddingBottom: 56, gap: 18 }}>
      <T size="head" weight="600">
        {spec.purpose || "Private reply"}
      </T>
      {captured && spec.fields.some((f) => f.type === "secret") && <T size="sub">Show is off while the screen is recorded or mirrored.</T>}
      {spec.fields.map((f) => (
        <Entry captured={captured} key={f.name} field={f} answer={answer} />
      ))}
      <T size="sub" color="textSecondary">
        {answer.first && "This is the first form from this node on this phone. Compare the fingerprint with axe runtimes list on your computer before sending.\n"}
        Node key · {spec.dispatcher}
        {"\n"}
        {fingerprint}
      </T>
      <T size="sub">Sealed on this phone. The server sees only ciphertext.</T>
      {!!answer.changed && (
        <>
          <T accessibilityRole="alert" color="statusDanger">
            The node key changed. Previously {answer.changed}. Verify the new fingerprint before trusting it.
          </T>
          <Soft danger label="Trust the new key" onPress={() => answer.accept()} />
        </>
      )}
      {!!answer.error && (
        <T accessibilityRole="alert" accessibilityLiveRegion="assertive" color="statusDanger">
          {answer.error}
        </T>
      )}
      <Action
        testID="seal-send"
        label={answer.busy ? "Sending…" : answer.uncertain ? "Check status" : "Seal and send"}
        disabled={!answer.ready}
        onPress={() => void answer.send()}
      />
    </ScrollView>
  );
}

// Measure inside the sheet. On the folded Duo the status items occupy
// the right edge. A sheet already inset by UIKit has no padding to add.
export function FormHeader() {
  const { left, right } = useSafeAreaInsets();
  return (
    <View testID="form-header" style={Platform.OS === "ios" && { paddingLeft: left, paddingRight: right }}>
      <Top title="Sealed form" />
    </View>
  );
}

const sheet = { shown: true, close: back };
export default function FormSheet() {
  const [captured, setCaptured] = useState(Platform.OS === "ios");
  const [answer] = useState(() => session.forms.current);
  useEffect(() => {
    if (!answer) back();
  }, [answer]);
  useEffect(() => {
    if (Platform.OS !== "android" || !answer) return;
    void privateSheet(true);
    return () => {
      void privateSheet(false);
    };
  }, [answer]);
  if (!answer) return null;
  const content = (
    <KeyboardAvoidingView behavior="padding" enabled={Platform.OS === "ios"} style={{ flex: 1 }}>
      <Contents answer={answer} captured={captured} />
    </KeyboardAvoidingView>
  );
  return (
    <SheetContext.Provider value={sheet}>
      <SheetFrame detents={PINS_DETENTS}>
        <SafeAreaProvider style={{ flex: 1 }}>
          <FormHeader />
          {Platform.OS === "ios" ? (
            <PasteView sealed onCaptureChange={(e) => setCaptured(e.nativeEvent.captured)} longText={0} onPasted={() => {}} style={{ flex: 1 }}>
              {content}
            </PasteView>
          ) : (
            content
          )}
        </SafeAreaProvider>
      </SheetFrame>
    </SheetContext.Provider>
  );
}
