// @vitest-environment jsdom
/** CopyButton: "Copied" shows only after the clipboard took the text, for 1.5 s from the last copy. */
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { mount, pass, useFakeClock } from "../test/dom";
import { CopyButton, type CopyHandler } from "./command";

useFakeClock();

const LINK = "https://axe.test/tasks/3";
const button = () => screen.getByRole("button", { name: "Copy task link" });
const shown = () => button().querySelector('[data-hidden="false"]')!.textContent;
const click = () => act(async () => void fireEvent.click(button()));
const setup = (onCopy: CopyHandler) => mount(<CopyButton text={LINK} label="Copy task link" onCopy={onCopy} />);

it.each<[string, CopyHandler]>([
  ["accepted", () => Promise.resolve(true)],
  ["reported nothing", () => undefined],
])("a copy the clipboard %s shows Copied, then Copy again after 1.5 s", async (_, answer) => {
  const onCopy = vi.fn(answer);
  setup(onCopy);
  expect(shown()).toBe("Copy");
  await click();
  expect(onCopy).toHaveBeenCalledWith(LINK);
  expect(shown()).toBe("Copied");
  await pass(1490);
  expect(shown()).toBe("Copied");
  await pass(10);
  expect(shown()).toBe("Copy");
});

it("shows nothing before the clipboard answered", async () => {
  let answer!: (ok: boolean) => void;
  setup(() => new Promise<boolean>((r) => (answer = r)));
  await click();
  expect(shown()).toBe("Copy");
  await act(async () => answer(true));
  expect(shown()).toBe("Copied");
});

it.each<[string, CopyHandler]>([
  ["refused", () => Promise.resolve(false)],
  ["rejected", () => Promise.reject(new Error("denied"))],
  ["threw", () => { throw new Error("denied"); }],
])("a copy that is %s never shows Copied, also right after one that worked", async (_, fail) => {
  const onCopy = vi.fn(fail);
  setup(onCopy);
  await click();
  expect(shown()).toBe("Copy");
  onCopy.mockImplementationOnce(() => true);
  await click();
  expect(shown()).toBe("Copied");
  await click();
  expect(shown()).toBe("Copy");
});

it("a second copy starts the 1.5 s again", async () => {
  setup(() => true);
  await click();
  await pass(1000);
  await click();
  await pass(1000);
  expect(shown()).toBe("Copied");
  await pass(500);
  expect(shown()).toBe("Copy");
});
