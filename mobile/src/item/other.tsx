/** What this version cannot show: its name, the way to it on a Mac that can, and its link. */
import { refView, type DesktopClient } from "@axe-os/client-core";
import { refIcons, type Icon } from "@axe-os/tokens";
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { builtIn, useView } from "../hooks";
import { copyOf, type Item } from "../links";
import { session } from "../session";
import { GUTTER } from "../theme";
import { Glyph } from "../ui/glyphs";
import { Action, Soft } from "../ui/parts";
import { T } from "../ui/text";
import { Top, useSheet } from "./sheet";

const NAMES: Record<string, [one: string, many: string]> = {
  service: ["Service", "services"],
  widget: ["Widget", "widgets"],
  tunnel: ["Tunnel", "tunnels"],
  goal: ["Goal", "goals"],
  routine: ["Routine", "routines"],
};
/** What a Desktop opens for another client (`ui.preview`, desktop/src/renderer/rc-app.ts). */
const ON_DESKTOP = new Set(["widget", "tunnel"]);

export function OtherView({ item }: { item: Extract<Item, { kind: "other" }> }) {
  const { ref } = item;
  const { shown } = useSheet();
  const kind = ref.slice(0, ref.indexOf(":"));
  const names = NAMES[kind];
  const own = builtIn(ref);
  const got = useView(names && !own ? { kind: "refs.batch", refs: [ref] } : null, shown)?.refs[ref];
  const v = own ? { title: own.title, status: "found" as const, description: "" } : refView(ref, got ?? undefined);
  const [macs, setMacs] = useState<DesktopClient[]>([]);
  const [said, setSaid] = useState("");
  const [copied, setCopied] = useState(false);
  const elsewhere = !own && ON_DESKTOP.has(kind) && v.status === "found";
  useEffect(() => {
    if (!elsewhere) return;
    const ac = new AbortController();
    // Refused or none: there is only the link.
    void session.desktops(ac.signal).then((r) => !ac.signal.aborted && r.ok && setMacs(r.value));
    return () => ac.abort();
  }, [elsewhere]);
  const open = async (mac: DesktopClient) => {
    setSaid("");
    const r = await session.openOnDesktop(mac.client_id, ref);
    setSaid(r.ok ? `Opened on ${mac.name}.` : r.error);
  };
  const copy = copyOf(item);
  return (
    <>
      <Top item={item} icon={<Glyph icon={own?.icon ?? (refIcons as Record<string, Icon>)[kind] ?? refIcons.missing} size={20} color="textSecondary" />} title={v.title} subtitle={names?.[0]} />
      <View style={s.body}>
        <T color="textSecondary">
          {v.status === "missing" ? `${v.description}.` : `This version of Axe can’t show ${own?.title ?? names?.[1] ?? "this link"} yet.`}
          {macs.length === 1 ? ` Axe is open on ${macs[0]!.name}.` : ""}
        </T>
        {macs.map((mac) => (
          <Action key={mac.client_id} label={`Open on ${mac.name}`} onPress={() => void open(mac)} />
        ))}
        <Soft label={copied ? "Copied" : copy.label} onPress={() => void Clipboard.setStringAsync(copy.text).then(() => setCopied(true))} />
        {!!said && (
          <T size="sub" color="textSecondary" accessibilityRole="alert">
            {said}
          </T>
        )}
      </View>
    </>
  );
}

const s = StyleSheet.create({ body: { paddingHorizontal: GUTTER, paddingTop: 4, gap: 14 } });
