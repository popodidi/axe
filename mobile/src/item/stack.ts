/** What lies in a sheet: the first page, and on top of it what was opened inside, each with a way back. */
import { useNavigation } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { BackHandler } from "react-native";
import { back as close } from "../back";
import { follow } from "../links";
import { openChat } from "../threads";

export function useStack(first: string) {
  const [stack, setStack] = useState<string[]>([first]);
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

  const push = useCallback((t: string) => setStack((s) => [...s, t]), []);
  /** Where a link inside leads: on top, or to a chat, which closes the sheet. */
  const go = useCallback(
    (target: string) =>
      void follow(target, {
        push,
        toChat: (id, parent) => {
          const { routes, index } = nav.getState() as { routes: { name: string; params?: { id?: string | number } }[]; index: number };
          const under = routes[index - 1];
          close();
          if (under?.name !== "chat/[id]" || Number(under.params?.id) !== id) openChat(id, parent);
        },
      }),
    [nav, push],
  );

  return { stack, push, back, go };
}
