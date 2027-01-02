/**
 * The sheet over a chat that shows one opened item, with Back for what was
 * opened inside it. The chat stays as it is underneath: its place, its draft.
 */
import { useMemo } from "react";
import { router, useLocalSearchParams } from "expo-router";
import { back as close } from "../back";
import { useSignedIn } from "../hooks";
import { SheetFrame } from "../item/frame";
import { useStack } from "../item/stack";
import { Layer, type LayerViewConfig } from "../item/view";
import { Follow, type InboxItemRef } from "../links";
import { DETENTS } from "../sheet-size";

export default function Open() {
  const { to = "", view: rawView, inbox: rawInbox } = useLocalSearchParams<{ to: string; view?: string; inbox?: string }>();
  const signedIn = useSignedIn(() => router.replace("/"));
  const { stack, back, go } = useStack(to);
  const initialView = useMemo<LayerViewConfig | undefined>(() => {
    if (!rawView) return undefined;
    try {
      return JSON.parse(rawView) as LayerViewConfig;
    } catch {
      return undefined;
    }
  }, [rawView]);
  const initialInbox = useMemo<InboxItemRef | undefined>(() => {
    if (!rawInbox) return undefined;
    try {
      const parsed = JSON.parse(rawInbox) as InboxItemRef;
      return parsed && typeof parsed.group === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }, [rawInbox]);
  if (!signedIn) return null;
  return (
    <Follow.Provider value={go}>
      <SheetFrame detents={DETENTS}>
        {stack.map((target, i) => (
          <Layer
            key={`${i}:${target}`}
            target={target}
            view={i === 0 ? initialView : undefined}
            inbox={i === 0 ? initialInbox : undefined}
            top={i === stack.length - 1}
            back={i > 0 ? back : undefined}
            close={close}
          />
        ))}
      </SheetFrame>
    </Follow.Provider>
  );
}
