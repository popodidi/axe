// @vitest-environment jsdom
/** The blocks the phone app draws too (client-core's widget-sample.ts): the same words and the same things to press. */
import type { Action } from "@axe-os/client-core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { actionsOf, filtersOf, partsOf, textsOf, widgetSamples } from "../../../../packages/client-core/src/widget-sample";
import { Blocks, type BlockContext } from "./blocks";

afterEach(cleanup);

const sorted = (all: readonly unknown[]) => all.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).sort();
function textsIn(root: Node): string[] {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out: string[] = [];
  while (walk.nextNode()) out.push(walk.currentNode.textContent ?? "");
  // Rows still to come are drawn as bars, with their words for a screen reader.
  for (const e of (root as Element).querySelectorAll('[role="status"][aria-label]')) out.push(e.getAttribute("aria-label")!);
  return partsOf(out);
}

it.each(widgetSamples)("$name: says and does what the phone does", ({ blocks }) => {
  const did: Action[] = [];
  const type = vi.fn();
  const ctx: BlockContext = { name: "sample", paneId: "p", shown: null, typed: {}, act: (a) => void did.push(a), type, manage: () => undefined };
  const { container } = render(<Blocks blocks={blocks} ctx={ctx} />);
  expect(sorted(textsIn(container))).toEqual(sorted(textsOf(blocks)));

  for (const b of screen.queryAllByRole("radio").concat(screen.queryAllByRole("button"))) fireEvent.click(b);
  expect(sorted(did)).toEqual(sorted(actionsOf(blocks)));

  for (const f of filtersOf(blocks)) {
    if (f.kind === "search") {
      fireEvent.change(screen.getByLabelText(f.label), { target: { value: "map" } });
      expect(type).toHaveBeenLastCalledWith(f.key, "map");
    }
    if (f.kind !== "select") continue;
    fireEvent.click(screen.getByRole("combobox", { name: new RegExp(`^${f.label}`) }));
    const options = within(screen.getByRole("listbox")).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(f.options.map((o) => o.label));
    const other = f.options.findLastIndex((o) => o.value !== f.value);
    fireEvent.click(options.at(other)!);
    if (other < 0) continue;
    expect(did.at(-1)).toEqual({ set: { [f.key]: f.options[other]!.value } });
  }
});
