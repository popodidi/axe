// @vitest-environment jsdom
/** The searches the phone app runs too (client-core's cmdk-sample.ts): the same data and words find the same rows. */
import { CMDK_DEBOUNCE_MS } from "@axe-os/client-core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sample, sampleSearches } from "../../../packages/client-core/src/cmdk-sample";
import { unchatted } from "../shared/api-types";
import { MockApi, withMockHub } from "../test/mock-api";
import { AxeContext } from "./api";
import { Cmdk } from "./components/cmdk";

beforeEach(() => void vi.useFakeTimers({ now: sample.now }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(sampleSearches)("⌘K finds for “$typed” what the phone finds", async ({ typed, finds }) => {
  const api = new MockApi(new Map(), false);
  api.chats = structuredClone(sample.chats);
  api.bots = structuredClone(sample.bots);
  api.searchCatalog = structuredClone(sample.items);
  render(
    <AxeContext.Provider value={withMockHub(api)}>
      <Cmdk me="owner" fresh={unchatted(sample.bots, sample.chats)} onPick={() => {}} onClose={() => {}} />
    </AxeContext.Provider>,
  );
  await act(async () => {});
  if (typed) fireEvent.change(screen.getByRole("combobox"), { target: { value: typed } });
  await act(async () => void (await vi.advanceTimersByTimeAsync(CMDK_DEBOUNCE_MS + 50)));
  expect(screen.queryAllByRole("option").map((o) => o.id.slice("cmdk-".length))).toEqual(finds);
});
