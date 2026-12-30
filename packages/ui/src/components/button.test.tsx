// @vitest-environment jsdom
/** Button: when a click counts, and what a busy one tells a screen reader. */
import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { mount } from "../test/dom";
import { Button, type ButtonProps } from "./button";

const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
const setup = (props: ButtonProps) => {
  const onClick = vi.fn();
  const view = mount(<Button {...props} onClick={onClick}>Save</Button>);
  return { onClick, ...view, set: (p: ButtonProps) => view.rerender(<Button {...p} onClick={onClick}>Save</Button>) };
};

it.each([
  ["busy", { busy: true }],
  ["disabled", { disabled: true }],
  ["busy and disabled", { busy: true, disabled: true }],
])("takes no click while %s, and takes one again after", async (_, props) => {
  const { user, onClick, set } = setup(props);
  await user.click(save());
  expect(onClick).not.toHaveBeenCalled();
  set({});
  await user.click(save());
  expect(onClick).toHaveBeenCalledTimes(1);
});

it("says it is busy and keeps its name, and stays focusable", () => {
  const { set } = setup({ busy: true });
  expect(save().getAttribute("aria-busy")).toBe("true");
  expect(save().disabled).toBe(false);
  set({});
  expect(save().hasAttribute("aria-busy")).toBe(false);
});

it("does not submit the form it is in", async () => {
  const onSubmit = vi.fn((e: { preventDefault(): void }) => e.preventDefault());
  const { user } = mount(<form onSubmit={onSubmit}><Button>Save</Button></form>);
  await user.click(save());
  expect(onSubmit).not.toHaveBeenCalled();
});
