/** The blocks Desktop draws too (client-core's widget-sample.ts): the same words and the same things to press. */
import type { Action } from "@axe-os/client-core";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { actionsOf, filtersOf, partsOf, textsOf, widgetSamples } from "../../../packages/client-core/src/widget-sample";
import { rowsOf, type BlockContext } from "./blocks";

beforeEach(() => jest.useFakeTimers({ advanceTimers: true }));
afterEach(() => jest.useRealTimers());

const sorted = (all: readonly unknown[]) => all.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).sort();
type Drawn = { children: (Drawn | string)[] | null } | string | null;
const wordsIn = (el: Drawn | Drawn[]): string[] => (Array.isArray(el) ? el.flatMap(wordsIn) : typeof el === "string" ? [el] : (el?.children ?? []).flatMap(wordsIn));

test.each(widgetSamples)("$name: says and does what Desktop does", async ({ blocks }) => {
  const did: Action[] = [];
  const type = jest.fn();
  const ctx: BlockContext = { typed: {}, act: (a) => void did.push(a), type };
  await render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 800 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
      {rowsOf(blocks, ctx).map((r) => (
        <View key={r.key}>{r.el()}</View>
      ))}
    </SafeAreaProvider>,
  );
  // What is on its way says so after a moment.
  await act(async () => jest.advanceTimersByTime(400));
  expect(sorted(partsOf(wordsIn(screen.toJSON() as Drawn)))).toEqual(sorted(textsOf(blocks)));

  const filters = filtersOf(blocks);
  const own = (name: string) => filters.some((f) => name === f.label || name.startsWith(`${f.label}: `));
  for (const b of [...screen.queryAllByRole("tab"), ...screen.queryAllByRole("button").filter((b) => !own(String(b.props.accessibilityLabel)))]) await fireEvent.press(b);
  expect(sorted(did)).toEqual(sorted(actionsOf(blocks)));

  for (const f of filters) {
    if (f.kind === "search") {
      await fireEvent.press(screen.getByRole("button", { name: f.label }));
      await fireEvent.changeText(screen.getByPlaceholderText(f.placeholder!), "map");
      expect(type).toHaveBeenLastCalledWith(f.key, "map");
    }
    if (f.kind !== "select") continue;
    const other = f.options.findLast((o) => o.value !== f.value) ?? f.options[0];
    await fireEvent.press(screen.getByRole("button", { name: new RegExp(`^${f.label}: `) }));
    expect(screen.getAllByRole("menuitem").map((o) => o.props.accessibilityLabel)).toEqual(f.options.map((o) => o.label));
    await fireEvent.press(screen.getByRole("menuitem", { name: other.label }));
    expect(did.at(-1)).toEqual({ set: { [f.key]: other.value } });
    expect(screen.queryByRole("menuitem")).toBeNull();
  }
});
