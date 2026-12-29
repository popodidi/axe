/**
 * The sheet over a chat that shows one opened item, with Back for what was
 * opened inside it. The chat stays as it is underneath: its place, its draft.
 */
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { BackHandler } from "react-native";
import { back as close } from "../back";
import { useSignedIn } from "../hooks";
import { SheetFrame } from "../item/frame";
import { Layer } from "../item/view";
import { Follow, follow } from "../links";
import { DETENTS } from "../sheet-size";
import { openChat } from "../threads";

export default function Open() {
  const { to = "" } = useLocalSearchParams<{ to: string }>();
  const signedIn = useSignedIn(() => router.replace("/"));
  const [stack, setStack] = useState<string[]>([to]);
  const nav = useNavigation();

  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  const deep = stack.length > 1;
  useEffect(() => {
    if (!deep) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      back();
      return true;
    });
    return () => sub.remove();
  }, [back, deep]);

  const go = useCallback(
    (target: string) =>
      void follow(target, {
        push: (t) => setStack((s) => [...s, t]),
        toChat: (id, parent) => {
          const { routes, index } = nav.getState() as { routes: { name: string; params?: { id?: string | number } }[]; index: number };
          const under = routes[index - 1];
          close();
          if (under?.name !== "chat/[id]" || Number(under.params?.id) !== id) openChat(id, parent);
        },
      }),
    [nav],
  );

  if (!signedIn) return null;
  return (
    <Follow.Provider value={go}>
      <SheetFrame detents={DETENTS}>
        {stack.map((target, i) => (
          <Layer key={`${i}:${target}`} target={target} top={i === stack.length - 1} back={i > 0 ? back : undefined} close={close} />
        ))}
      </SheetFrame>
    </Follow.Provider>
  );
}
