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
import { Follow } from "../links";
import { DETENTS } from "../sheet-size";

export default function Open() {
  const { to = "", view: rawView } = useLocalSearchParams<{ to: string; view?: string }>();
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
  if (!signedIn) return null;
  return (
    <Follow.Provider value={go}>
      <SheetFrame detents={DETENTS}>
        {stack.map((target, i) => (
          <Layer key={`${i}:${target}`} target={target} view={i === 0 ? initialView : undefined} top={i === stack.length - 1} back={i > 0 ? back : undefined} close={close} />
        ))}
      </SheetFrame>
    </Follow.Provider>
  );
}
