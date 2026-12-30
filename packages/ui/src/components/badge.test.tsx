// @vitest-environment jsdom
/** The small display parts that decide something: what they show and what a screen reader hears. */
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { mount } from "../test/dom";
import { LabelChips, StatusPill } from "./badge";
import { Alert, Skeleton } from "./feedback";
import { PanelHead } from "./panel";

it.each(["pending", "in_progress", "blocked", "waiting", "escalated", "done"])("a %s pill has its symbol", (state) => {
  const { container } = mount(<StatusPill state={state}>State</StatusPill>);
  expect(container.querySelector("svg")).not.toBeNull();
});

it("a state of a newer server is a pill with its words and no symbol", () => {
  const { container } = mount(<StatusPill state="frozen">Frozen</StatusPill>);
  expect(screen.getByText("Frozen")).toBeTruthy();
  expect(container.querySelector("svg")).toBeNull();
});

it("labels show up to the limit, then how many more, and name them all", () => {
  const { rerender, container } = mount(<LabelChips labels={["ops", "cloud", "ui"]} max={2} />);
  expect([...screen.getByLabelText("Labels: ops, cloud, ui").children].map((c) => c.textContent)).toEqual(["ops", "cloud", "+1"]);
  rerender(<LabelChips labels={["ops", "cloud"]} max={2} />);
  expect([...screen.getByLabelText("Labels: ops, cloud").children].map((c) => c.textContent)).toEqual(["ops", "cloud"]);
  rerender(<LabelChips labels={[]} />);
  expect(container.textContent).toBe("-");
});

it("loading, failure and a panel's head reach a screen reader", () => {
  mount(
    <>
      <Skeleton label="Loading tasks" lines={4} />
      <Alert>It broke</Alert>
      <PanelHead label="Runs" />
    </>,
  );
  expect(screen.getByRole("status", { name: "Loading tasks" }).children).toHaveLength(4);
  expect(screen.getByRole("alert").textContent).toBe("It broke");
  expect(screen.getByRole("heading", { name: "Runs" })).toBeTruthy();
});
