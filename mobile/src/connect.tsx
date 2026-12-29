import { colors, controlHeight, radius } from "@axe-os/tokens";
import * as Clipboard from "expo-clipboard";
import { useRef, useState, type ComponentRef, type ReactNode, type Ref } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Switch, TextInput, View, type TextInputProps } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { parseAddress, validKey } from "./address";
import { probe } from "./probe";
import { safeFetch, session } from "./session";
import { useTheme } from "./theme";
import { Glyph, warningIcon } from "./ui/glyphs";
import { Action } from "./ui/parts";
import { MONO, T } from "./ui/text";

function Field({ label, trailing, inputRef, ...input }: { label: string; trailing?: ReactNode; inputRef?: Ref<ComponentRef<typeof TextInput>> } & TextInputProps) {
  const theme = useTheme();
  return (
    <View style={s.field}>
      <T size="body" weight="500">
        {label}
      </T>
      <View style={[s.box, { backgroundColor: theme.surface2 }]}>
        <TextInput
          ref={inputRef}
          accessibilityLabel={label}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          placeholderTextColor={theme.textTertiary}
          selectionColor={theme.accentBlue}
          style={[s.input, { color: theme.textPrimary }]}
          {...input}
        />
        {trailing}
      </View>
    </View>
  );
}

/** `address`: filled in when a known server needs a new key. */
export function Connect({ address: known = "", onDone }: { address?: string; onDone?: () => void }) {
  const theme = useTheme();
  const [text, setText] = useState(known);
  const [key, setKey] = useState("");
  const [allowed, setAllowed] = useState(false);
  /** HTTPS did not answer at this address: plain HTTP can be allowed. */
  const [insecure, setInsecure] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const keyInput = useRef<ComponentRef<typeof TextInput>>(null);

  const address = parseAddress(text);
  const offerHttp = !!address?.local && (address.typedHttp || insecure);
  const ready = !!text.trim() && !!key && !busy;

  const changeAddress = (next: string) => {
    // Permission is for one address: another one asks again.
    if (parseAddress(next)?.host !== address?.host) {
      setAllowed(false);
      setInsecure(false);
    }
    setError("");
    setText(next);
  };
  const changeKey = (next: string) => {
    setError("");
    setKey(next.trim());
  };

  const connect = async () => {
    if (busy) return;
    if (!address) return setError("This is not a server address. Enter a name like axe.example.com, without a path.");
    if (!validKey(key)) return setError("This is not an API key. Copy it again from your server.");
    setBusy(true);
    setError("");
    try {
      const r = await probe(address, key, offerHttp && allowed, safeFetch);
      if (r.ok) {
        // iOS offers to save a hidden field's text as a password when the field goes away.
        setKey("");
        await session.connect({ url: r.url, key });
        onDone?.();
        return;
      }
      if (r.reason === "insecure") setInsecure(true);
      setError(r.message);
    } catch {
      setKey(key);
      setError("The key could not be saved on this phone. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={s.fill}>
      <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <ScrollView style={s.fill} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
          <T weight="600" accessibilityRole="header" style={s.title}>
            Your own server
          </T>
          <Field
            testID="address"
            label="Address"
            value={text}
            onChangeText={changeAddress}
            placeholder="axe.example.com"
            keyboardType="url"
            textContentType="URL"
            autoComplete="off"
            returnKeyType="next"
            onSubmitEditing={() => keyInput.current?.focus()}
          />
          <View style={s.field}>
            <Field
              testID="key"
              inputRef={keyInput}
              label="API key"
              value={key}
              onChangeText={changeKey}
              placeholder="Paste the key"
              secureTextEntry
              autoComplete="off"
              textContentType="none"
              returnKeyType="go"
              onSubmitEditing={() => void connect()}
              trailing={
                <Pressable accessibilityRole="button" accessibilityLabel="Paste the key" onPress={() => void Clipboard.getStringAsync().then(changeKey)} style={({ pressed }) => [s.paste, pressed && s.pressed]}>
                  <T size="body" weight="500">
                    Paste
                  </T>
                </Pressable>
              }
            />
            <T size="sub" color="textTertiary">
              On your server, run: <T size="sub" color="textTertiary" style={s.command}>axe token create --label phone</T>
            </T>
          </View>
          {!!error && (
            <T color="statusDanger" accessibilityRole="alert">
              {error}
            </T>
          )}
          {offerHttp && (
            <View style={s.warning}>
              <View style={s.line}>
                <Glyph icon={warningIcon} color="statusWarning" size={19} />
                <T weight="600" color="statusWarning" style={s.fill}>
                  This connection is not encrypted
                </T>
              </View>
              <T color="textSecondary">Others on the same network could read your chats and use your key. Continue only on a network you trust.</T>
              <View style={s.line}>
                <T style={s.fill} accessible={false} onPress={() => setAllowed(!allowed)}>
                  Allow this address without encryption
                </T>
                <Switch testID="allow-http" accessibilityLabel="Allow this address without encryption" value={allowed} onValueChange={setAllowed} trackColor={{ true: theme.accentTeal, false: theme.surface3 }} thumbColor={Platform.OS === "android" ? colors.light.surface1 : undefined} />
              </View>
            </View>
          )}
        </ScrollView>
        <View style={s.bottom}>
          <Action label={busy ? "Connecting…" : "Connect"} disabled={!ready} onPress={() => void connect()} />
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  content: { paddingHorizontal: 24, paddingBottom: 24, gap: 26 },
  title: { textAlign: "center", paddingVertical: 14 },
  field: { gap: 8 },
  /** Two dashes in a row join into one in the text font. */
  command: { fontFamily: MONO },
  box: { flexDirection: "row", alignItems: "center", borderRadius: radius.lg, minHeight: 50 },
  input: { flex: 1, fontSize: 17, paddingHorizontal: 16, paddingVertical: 12, minHeight: 50 },
  paste: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, paddingHorizontal: 16, justifyContent: "center" },
  warning: { gap: 10 },
  line: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: controlHeight.touch },
  bottom: { paddingHorizontal: 24, paddingVertical: 12 },
  pressed: { opacity: 0.6 },
});
