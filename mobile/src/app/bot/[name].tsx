/** A bot's page in a sheet, over the home screen or its chat; what a line opens lies on top of it. */
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback } from "react";
import { back as close } from "../../back";
import { useSignedIn } from "../../hooks";
import { BotView, PART, type BotPart } from "../../item/bot";
import { SheetFrame } from "../../item/frame";
import { useStack } from "../../item/stack";
import { Layer, Over } from "../../item/view";
import { Follow } from "../../links";
import { PINS_DETENTS } from "../../sheet-size";

export default function BotSheet() {
  const { name = "" } = useLocalSearchParams<{ name: string }>();
  const signedIn = useSignedIn(() => router.replace("/"));
  const { stack, push, back, go } = useStack(PART);
  const nav = useNavigation();
  const open = useCallback((part: BotPart) => push(PART + part), [push]);
  const renamed = useCallback(
    (to: string) => {
      // The empty chat below is with the bot of the old name.
      const { routes, index } = nav.getState() as { routes: { key: string; params?: { bot?: string } }[]; index: number };
      const under = routes[index - 1];
      if (under?.params?.bot === name) nav.dispatch({ type: "SET_PARAMS", payload: { params: { bot: to } }, source: under.key });
      router.setParams({ name: to });
      back();
    },
    [back, name, nav],
  );
  if (!signedIn) return null;
  return (
    <Follow.Provider value={go}>
      <SheetFrame detents={PINS_DETENTS}>
        {stack.map((at, i) => {
          const layer = { top: i === stack.length - 1, back: i > 0 ? back : undefined, close };
          return at.startsWith(PART) ? (
            <Over key={`${i}:${at}`} {...layer}>
              <BotView name={name} part={(at.slice(PART.length) || null) as BotPart | null} open={open} onRenamed={renamed} />
            </Over>
          ) : (
            <Layer key={`${i}:${at}`} target={at} {...layer} />
          );
        })}
      </SheetFrame>
    </Follow.Provider>
  );
}
