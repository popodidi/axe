import type { FormCard as Card } from "@axe-os/api-types";
import { cardState, closesIn, specOf, targetOf, type OpenedForm } from "@axe-os/client-core/sealing";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { parseUrl, sealing } from "../forms";
import { useNow, useView } from "../hooks";
import { session } from "../session";
import { Action } from "./parts";
import { T } from "./text";

// Cache the signed contents only. The expected id, clock, server state
// and key trust are checked independently of recycled message rows.
const verified = new Map<string, Promise<OpenedForm>>();
async function verifyLink(link: string) {
  const head = specOf(link, parseUrl);
  const form = await sealing("").openFormLink(link, head.form, Date.parse(head.expires) - 1);
  // node_bind::parse accepts these ASCII characters. Signed forms use the bare id.
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(form.spec.dispatcher)) throw new Error("Invalid node name");
  return form;
}
export function verifiedLink(link: string) {
  let result = verified.get(link);
  if (!result) {
    result = verifyLink(link);
    if (verified.size >= 64) verified.delete(verified.keys().next().value!);
    verified.set(link, result);
  }
  return result;
}

export function FormCard({ card, readOnly }: { card: Card; readOnly: boolean }) {
  const [opened, setOpened] = useState<OpenedForm | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    async function verify() {
      try {
        const form = await verifiedLink(card.link);
        if (card.id && card.id !== form.spec.form) throw new Error();
        if (live) setOpened(form);
      } catch {
        if (live) setBad("The link, signature or node key is invalid.");
      }
    }
    void verify();
    return () => {
      live = false;
    };
  }, [card.id, card.link]);
  const detail = useView(opened ? { kind: "form.detail", formId: opened.spec.form } : null);
  const now = useNow(opened ? 1000 : null);
  // A cached open detail must not undo an answer already visible in chat.
  const state = cardState({ opened, bad, server: detail?.form, card: card.state, done: false, sending: card.state === "submitted", now });
  if (bad)
    return (
      <T color="statusDanger" accessibilityRole="alert">
        Cannot verify sealed form. {bad}
      </T>
    );
  if (!opened) return <T>Checking the form’s signature…</T>;
  const { fields, purpose } = opened.spec;
  const target = targetOf(opened.spec);
  return (
    <View style={{ gap: 8 }}>
      <T size="sub" color="textSecondary" weight="600">
        Sealed form
      </T>
      <T size="head" weight="600">
        {purpose || "Private reply"}
      </T>
      <T size="sub" color="textSecondary">
        {[target && "For " + target, fields.length + " field" + (fields.length === 1 ? "" : "s"), state === "open" && closesIn(opened.expires - now)].filter(Boolean).join(" · ")}
      </T>
      {readOnly &&
        fields.map((f) => (
          <T key={f.name}>
            {f.label || f.name} · {f.type}
          </T>
        ))}
      {state === "open" ? (
        readOnly ? (
          <T>Read-only chat</T>
        ) : (
          <Action
            label="Fill form"
            disabled={detail?.stale}
            onPress={() => {
              if (session.forms.open(session, card.link, opened)) router.push("/sealed-form");
            }}
          />
        )
      ) : (
        <T weight="600">{state === "delivered" ? "✓ Delivered" : state === "expired" ? "Expired" : "Sent · held until the node reconnects"}</T>
      )}
    </View>
  );
}
