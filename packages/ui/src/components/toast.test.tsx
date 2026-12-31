// @vitest-environment jsdom
/**
 * The toast stack: which toasts show, for how long, and how they are
 * announced. Pause on hover and the Dismiss button need a real pointer
 * (tests/overlays.mbt.spec.ts).
 */
import { act, screen } from "@testing-library/react";
import { useEffect } from "react";
import { expect, it } from "vitest";
import { mount, pass, fakeClock } from "../test/dom";
import { ToastProvider, useToast, type ToastApi } from "./toast";

fakeClock();

let api: ToastApi;
function Bind({ onApi }: { onApi(api: ToastApi): void }) {
  const toast = useToast();
  useEffect(() => onApi(toast), [toast, onApi]);
  return null;
}
const all = () => [...document.querySelectorAll<HTMLElement>("[data-kind]")];
/** The toasts a person sees, top first. */
const shown = () => all().filter((t) => !t.hasAttribute("data-limited")).map((t) => t.textContent);
async function push(...titles: string[]) {
  const ids: string[] = [];
  for (const t of titles) act(() => void ids.push(api.info(t)));
  await pass(50);
  return ids;
}
const setup = () => mount(<ToastProvider errorAction={<button type="button">Report</button>}><Bind onApi={(a) => void (api = a)} /></ToastProvider>);

it("shows the newest three, newest first; an older one comes back when there is room", async () => {
  setup();
  const ids = await push("A", "B", "C", "D");
  expect(shown()).toEqual(["D", "C", "B"]);
  act(() => api.dismiss(ids[2]!));
  await pass(50);
  expect(shown()).toEqual(["D", "B", "A"]);
});

it("each toast leaves 4 s after it came", async () => {
  setup();
  await push("A");
  await pass(2000);
  await push("B");
  await pass(1800);
  expect(shown()).toEqual(["B", "A"]);
  await pass(200);
  expect(shown()).toEqual(["B"]);
  await pass(2000);
  expect(all()).toEqual([]);
});

it("an error is an alert with the app's action; the others are polite", async () => {
  setup();
  act(() => {
    api.success("Saved", "All of it");
    api.error("Not saved", "Try again");
  });
  await pass(50);
  expect(screen.getByRole("region").getAttribute("aria-live")).toBe("polite");
  const error = screen.getByRole("alertdialog", { hidden: true });
  expect(error.textContent).toContain("Not savedTry again");
  expect(error.textContent).toContain("Report");
  const saved = screen.getByRole("dialog", { name: "Saved" });
  expect(saved.textContent).toContain("All of it");
  expect(saved.textContent).not.toContain("Report");
});

it("a newer toast about the same thing takes the place of the last", async () => {
  setup();
  act(() => {
    api.info("Saving", undefined, "name");
    api.info("Other");
  });
  act(() => void api.success("Saved", undefined, "name"));
  await pass(50);
  expect(shown().toSorted()).toEqual(["Other", "Saved"]);
});
