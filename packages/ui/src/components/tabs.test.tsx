// @vitest-environment jsdom
/** Tabs (controlled): the caller's value is the selected tab, and the underline sits under it. */
import { screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount } from "../test/dom";
import { Tabs } from "./tabs";

const TABS = ["Spec", "Events", "Runs"];
const onChange = vi.fn();
const selected = () => screen.getAllByRole("tab").filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.textContent);
const underline = () => {
  const { style } = document.querySelector<HTMLElement>('[role="tablist"] > [aria-hidden]')!;
  return [style.getPropertyValue("--tab-left"), style.getPropertyValue("--tab-width")];
};

function Page() {
  const [value, setValue] = useState("Events");
  return (
    <>
      <Tabs aria-label="Task" tabs={TABS} value={value} onChange={(t) => (onChange(t), setValue(t))} />
      <button type="button" onClick={() => setValue("Spec")}>Back</button>
    </>
  );
}

// jsdom has no layout: tab i is 100 px to the right of the one before and 10 px wider.
const at = (el: HTMLElement) => Math.max(0, TABS.indexOf(el.dataset.label ?? ""));
beforeEach(() => {
  onChange.mockClear();
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) { return 100 * at(this); });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return 40 + 10 * at(this); });
});
afterEach(() => vi.restoreAllMocks());

it("a click selects that tab, moves the underline and keeps focus there", async () => {
  const { user } = mount(<Page />);
  expect(screen.getByRole("tablist", { name: "Task" })).toBeTruthy();
  expect(selected()).toEqual(["Events"]);
  expect(underline()).toEqual(["100px", "50px"]);
  await user.click(screen.getByRole("tab", { name: "Runs" }));
  expect(onChange.mock.calls).toEqual([["Runs"]]);
  expect(selected()).toEqual(["Runs"]);
  expect(underline()).toEqual(["200px", "60px"]);
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Runs" }));
});

it("follows a value the page changed itself, such as a restored address", async () => {
  const { user } = mount(<Page />);
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(selected()).toEqual(["Spec"]);
  expect(underline()).toEqual(["0px", "40px"]);
  expect(onChange).not.toHaveBeenCalled();
});

it("selects nothing by itself: the caller decides", async () => {
  const { user } = mount(<Tabs tabs={TABS} value="Spec" onChange={onChange} />);
  await user.click(screen.getByRole("tab", { name: "Runs" }));
  expect(onChange).toHaveBeenCalledWith("Runs");
  expect(selected()).toEqual(["Spec"]);
});
