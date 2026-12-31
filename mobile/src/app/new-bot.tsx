/** A new bot: Desktop's form (new-bot.tsx) with its rules and words, and then its chat. */
import { botNameProblem, ROLE_CAP } from "@axe-os/api-types";
import { EMPTY_BOT, notCreated, pickOf, works, type NewBotDraft } from "@axe-os/client-core/bot-manage";
import { router } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, Keyboard, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { back } from "../back";
import { useBots, useRights, useRuntimes } from "../bots";
import { useSignedIn } from "../hooks";
import { Choice, dotOf, Section } from "../item/bot-parts";
import { SheetFrame } from "../item/frame";
import { Loading, SheetContext, Top } from "../item/sheet";
import { session } from "../session";
import { PINS_DETENTS } from "../sheet-size";
import { GUTTER } from "../theme";
import { openNewChat } from "../threads";
import { Field } from "../ui/field";
import { Glyph, plusIcon } from "../ui/glyphs";
import { Action } from "../ui/parts";
import { T } from "../ui/text";

const sheet = { shown: true, close: back };

function Form() {
  const { bottom } = useSafeAreaInsets();
  const rights = useRights();
  const bots = useBots();
  const { nodes, rows, loading } = useRuntimes(bots);
  const [draft, setDraft] = useState<NewBotDraft>(EMPTY_BOT);
  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState(false);
  const { online, node, runtimes, runtime, bot } = pickOf(draft, nodes, rows);
  const typed = draft.name.trim();
  const long = draft.purpose.length > ROLE_CAP;
  const usable = runtimes.filter(works);
  const why = rights.gone.has("createBot") ? "This server is too old for that. Update it to use it here." : rights.why(["createBot"]);
  const set = (more: Partial<NewBotDraft>) => {
    setDraft({ ...draft, ...more });
    setFailed("");
  };
  const create = async () => {
    if (!bot || busy) return;
    setBusy(true);
    setFailed("");
    try {
      await session.change({ type: "createBot", bot });
    } catch (e) {
      const { taken, text } = notCreated(e, bot.name);
      if (taken) setRefused({ name: bot.name, text });
      else setFailed(text);
      setBusy(false);
      return;
    }
    AccessibilityInfo.announceForAccessibility(`${bot.name} is ready`);
    Keyboard.dismiss();
    back();
    openNewChat(bot.name);
  };
  return (
    <ScrollView testID="new-bot" style={s.fill} nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={[s.form, { paddingBottom: Math.max(bottom, 16) + 8 }]}>
      <Field
        testID="new-bot-name"
        label="Name"
        value={draft.name}
        onChangeText={(name) => set({ name: name.toLowerCase() })}
        placeholder="scout"
        editable={!busy}
        autoComplete="off"
        returnKeyType="next"
        problem={refused?.name === typed ? refused.text : typed ? botNameProblem(typed) : null}
      />
      <Field
        testID="new-bot-purpose"
        label="What is it for?"
        value={draft.purpose}
        onChangeText={(purpose) => set({ purpose })}
        placeholder="Runs the web shop: orders, stock and questions from customers"
        editable={!busy}
        multiline
        autoCapitalize="sentences"
        autoCorrect
        spellCheck
        style={s.purpose}
        problem={long ? `At most ${ROLE_CAP} characters here. The rest can go on its Identity page in Axe on a computer.` : null}
      />
      {online.length > 1 && (
        <Section title="Node">
          <View accessibilityRole="radiogroup" accessibilityLabel="Node">
            {online.map((n) => (
              <Choice key={n.name} testID={`node-${n.name}`} title={n.title || n.name} picked={n.name === node?.name} off={busy} onPick={() => set({ node: n.name, agent: null })} />
            ))}
          </View>
        </Section>
      )}
      <Section title="Runtime">
        {usable.length ? (
          <View accessibilityRole="radiogroup" accessibilityLabel="Runtime">
            {usable.map((r) => (
              <Choice key={r.id} testID={`runtime-${r.r.name}`} title={r.title} dot={dotOf(r)} picked={r === runtime} off={busy} onPick={() => set({ node: node?.name ?? null, agent: r.r.name })} />
            ))}
          </View>
        ) : loading ? (
          <Loading label="Loading runtimes…" bare />
        ) : (
          <T color="textSecondary">None is ready{node?.title ? ` on ${node.title}` : ""}. Log one in in Axe on a computer, then make the bot here.</T>
        )}
      </Section>
      {!!(failed || why) && (
        <T size="sub" color={failed ? "statusDanger" : "textSecondary"} accessibilityRole="alert">
          {failed || why}
        </T>
      )}
      <Action testID="create-bot" label={busy ? "Making it…" : "Create bot"} disabled={!bot || busy || !rights.can("createBot")} onPress={() => void create()} />
    </ScrollView>
  );
}

export default function NewBotSheet() {
  const signedIn = useSignedIn(() => router.replace("/"));
  if (!signedIn) return null;
  return (
    <SheetContext.Provider value={sheet}>
      <SheetFrame detents={PINS_DETENTS}>
        <Top icon={<Glyph icon={plusIcon} size={20} color="textSecondary" />} title="New bot" subtitle="Its chat opens as soon as it is made" />
        <KeyboardAvoidingView behavior="padding" enabled={Platform.OS === "ios"} style={s.fill}>
          <Form />
        </KeyboardAvoidingView>
      </SheetFrame>
    </SheetContext.Provider>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  form: { paddingHorizontal: GUTTER, paddingTop: 12, gap: 20 },
  purpose: { minHeight: 96, textAlignVertical: "top" },
});
