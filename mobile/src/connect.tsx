import { colors, controlHeight } from "@axe-os/tokens";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState, type ComponentRef } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Switch, View, type TextInput } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { parseAddress, validKey } from "./address";
import { badLink, hasPairingScheme, listenForPairing, readPairing, type Pairing } from "./pairing";
import { probe } from "./probe";
import { safeFetch, session } from "./session";
import { useTheme } from "./theme";
import { Field } from "./ui/field";
import { Glyph, warningIcon } from "./ui/glyphs";
import { Action, Soft } from "./ui/parts";
import { MONO, T } from "./ui/text";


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
  const [link, setLink] = useState<Pairing | null>(null);
  const keyInput = useRef<ComponentRef<typeof TextInput>>(null);
  const lock = useRef(false);

  const address = link?.address ?? parseAddress(text);
  const offerHttp = !!address?.local && (address.typedHttp || insecure);
  const ready = (!!link || (!!text.trim() && !!key)) && !busy;

  const reset = (next: Pairing | null, message = "") => {
    link?.take();
    setAllowed(false);
    setInsecure(false);
    setError(message);
    setLink(next);
  };

  useEffect(() => {
    if (known) return;
    return listenForPairing((next) => {
      // A second link cannot change the host behind a press.
      if (!link && !lock.current) reset(next, next ? "" : badLink);
    });
  }, [known, link]);

  // A link pasted into either field must never become a bearer key.
  const pasted = (text: string) => {
    const next = readPairing(text);
    if (known) return setError("Disconnect before using a pairing link.");
    reset(next, next ? "" : badLink);
  };

  const pasteLink = async () => {
    if (lock.current) return;
    lock.current = true;
    const text = await Clipboard.getStringAsync().catch(() => "");
    lock.current = false;
    pasted(text);
  };

  const changeAddress = (next: string) => {
    if (hasPairingScheme(next.trim())) return pasted(next);
    // Permission is for one address: another one asks again.
    if (parseAddress(next)?.host !== address?.host) {
      setAllowed(false);
      setInsecure(false);
    }
    setError("");
    setText(next);
  };
  const changeKey = (next: string) => {
    if (hasPairingScheme(next.trim())) return pasted(next);
    setError("");
    setKey(next.trim());
  };

  const connect = async () => {
    if (lock.current) return;
    if (!address) return setError("This is not a server address. Enter a name like axe.example.com, without a path.");
    if (!link && !validKey(key)) return setError("This is not an API key. Copy it again from your server.");
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await probe(address, link?.take ?? key, offerHttp && allowed, safeFetch);
      if (r.ok) {
        // iOS offers to save a hidden field's text as a password when the field goes away.
        setKey("");
        await session.connect({ url: r.url, key: r.key });
        onDone?.();
        return;
      }
      if (link && r.reason !== "insecure") return reset(null, r.reason === "pair" ? r.message : r.message + " Get a new link or enter an API key.");
      if (r.reason === "insecure") setInsecure(true);
      setError(r.message);
    } catch {
      if (link) return reset(null, "The key could not be saved on this phone. Get a new pairing link.");
      setKey(key);
      setError("The key could not be saved on this phone. Try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={s.fill}>
      <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <ScrollView style={s.fill} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
          <T weight="600" accessibilityRole="header" maxFontSizeMultiplier={1.6} style={s.title}>
            {link ? "Connect to this server?" : "Your own server"}
          </T>
          {!!error && (
            <T color="statusDanger" accessibilityRole="alert">
              {error}
            </T>
          )}
          {link ? (
            <View style={s.field}>
              <T size="head" weight="600" maxFontSizeMultiplier={2} style={s.command}>
                {link.address.host}
              </T>
              <T color="textSecondary" maxFontSizeMultiplier={2}>Connect only if you know and trust this address.</T>
            </View>
          ) : (
            <>
              {!known && (
                <View style={s.field}>
                  <Soft label="Paste pairing link" disabled={busy} onPress={() => void pasteLink()} />
                  <T size="sub" color="textTertiary">
                    On your server, run: <T size="sub" color="textTertiary" style={s.command}>axe token pair</T>
                  </T>
                </View>
              )}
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
            </>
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
          {link && <Soft label="Cancel" disabled={busy} onPress={() => reset(null)} />}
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
  paste: { minHeight: controlHeight.touch, minWidth: controlHeight.touch, paddingHorizontal: 16, justifyContent: "center" },
  warning: { gap: 10 },
  line: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: controlHeight.touch },
  bottom: { gap: 12, paddingHorizontal: 24, paddingVertical: 12 },
  pressed: { opacity: 0.6 },
});
