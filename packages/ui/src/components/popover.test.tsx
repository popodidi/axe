// @vitest-environment jsdom
/**
 * The floating readouts: Popover (opens on a click, takes focus and gives it
 * back), Tooltip (opens on hover after 400 ms, at once on keyboard focus) and
 * AnchoredPopover (follows an element the caller tracks, never takes focus).
 */
import { act, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { mount, pass, useFakeClock } from "../test/dom";
import { layerOpen } from "./dialog";
import { AnchoredPopover, Popover, PopoverRow, Tooltip, TooltipProvider } from "./popover";

useFakeClock();

const button = (name: string) => screen.getByRole("button", { name });
/** Longer than any open or close transition, shorter than the hover delay. */
const SETTLE = 100;

describe("Popover", () => {
  const popup = () => screen.queryByRole("dialog", { name: "Cron 0 9 * * 1" });
  async function open() {
    const { user } = mount(
      <>
        <Popover title="Cron 0 9 * * 1" trigger={<button type="button">Next runs</button>}>
          <PopoverRow label="Mon" value="09:00" />
          <a href="#runs">All runs</a>
        </Popover>
        <button type="button">Elsewhere</button>
      </>,
    );
    expect(popup()).toBeNull();
    await user.click(button("Next runs"));
    await pass(SETTLE);
    return user;
  }

  it("opens on a click with focus inside, as a layer", async () => {
    await open();
    expect(popup()!.textContent).toContain("Mon09:00");
    expect(popup()!.contains(document.activeElement)).toBe(true);
    expect(button("Next runs").getAttribute("aria-expanded")).toBe("true");
    expect(layerOpen()).toBe(true);
  });

  it.each(["a second click", "Esc"])("closes on %s and gives focus back", async (how) => {
    const user = await open();
    await (how === "Esc" ? user.keyboard("{Escape}") : user.click(button("Next runs")));
    await pass(SETTLE);
    expect(popup()).toBeNull();
    expect(layerOpen()).toBe(false);
    expect(document.activeElement).toBe(button("Next runs"));
  });

  it("closes on a press elsewhere and leaves focus there", async () => {
    const user = await open();
    await user.click(button("Elsewhere"));
    await pass(SETTLE);
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(button("Elsewhere"));
  });
});

describe("Tooltip", () => {
  const tip = () => screen.queryByRole("tooltip")?.textContent ?? null;
  const setup = () =>
    mount(
      <TooltipProvider>
        <Tooltip content="The writer's full name">
          <button type="button">writer…</button>
        </Tooltip>
        <Tooltip content="The reader's full name">
          <button type="button">reader…</button>
        </Tooltip>
      </TooltipProvider>,
    ).user;

  it("opens after 400 ms under the pointer, closes when it leaves", async () => {
    const user = setup();
    await user.hover(button("writer…"));
    await pass(350);
    expect(tip()).toBeNull();
    await pass(100);
    expect(tip()).toBe("The writer's full name");
    expect(layerOpen()).toBe(false);
    await user.unhover(button("writer…"));
    await pass(SETTLE);
    expect(tip()).toBeNull();
  });

  it("never opens when the pointer only passes by", async () => {
    const user = setup();
    await user.hover(button("writer…"));
    await pass(200);
    await user.unhover(button("writer…"));
    await pass(1000);
    expect(tip()).toBeNull();
  });

  it("opens the next one at once when the pointer moves on from an open one", async () => {
    const user = setup();
    await user.hover(button("writer…"));
    await pass(450);
    await user.unhover(button("writer…"));
    await user.hover(button("reader…"));
    await pass(SETTLE);
    expect(tip()).toBe("The reader's full name");
  });

  it("opens at once on keyboard focus; Esc or moving on closes it", async () => {
    const user = setup();
    await user.tab();
    await pass(SETTLE);
    expect(tip()).toBe("The writer's full name");
    await user.keyboard("{Escape}");
    await pass(SETTLE);
    expect(tip()).toBeNull();
    await user.tab();
    await pass(SETTLE);
    expect(tip()).toBe("The reader's full name");
    await user.tab();
    await pass(SETTLE);
    expect(tip()).toBeNull();
  });

  it("closes when focus leaves, even under the pointer", async () => {
    const user = setup();
    await user.tab();
    await user.hover(button("writer…"));
    await pass(450);
    expect(tip()).toBe("The writer's full name");
    act(() => button("writer…").blur());
    await pass(SETTLE);
    expect(tip()).toBeNull();
  });
});

describe("AnchoredPopover", () => {
  const onClose = vi.fn();
  /** A chart's points: focus on one shows its readout. */
  function Chart() {
    const [point, setPoint] = useState<HTMLElement | null>(null);
    return (
      <>
        {["Mon", "Tue"].map((p) => (
          <button key={p} type="button" onFocus={(e) => setPoint(e.currentTarget)}>
            {p}
          </button>
        ))}
        <button type="button" onFocus={() => setPoint(null)}>
          End
        </button>
        <AnchoredPopover anchor={point} title={`On ${point?.textContent}`} onClose={() => (onClose(), setPoint(null))}>
          <PopoverRow label="Done" value={3} />
        </AnchoredPopover>
      </>
    );
  }
  const readout = () => screen.queryByRole("dialog")?.textContent ?? null;

  it("follows the point, never takes focus and is no layer; Esc asks to close", async () => {
    const { user } = mount(<Chart />);
    expect(readout()).toBeNull();
    for (const day of ["Mon", "Tue"]) {
      await user.tab();
      await pass(SETTLE);
      expect(readout()).toBe(`On ${day}Done3`);
      expect(document.activeElement).toBe(button(day));
      expect(layerOpen()).toBe(false);
    }
    await user.keyboard("{Escape}");
    await pass(SETTLE);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(readout()).toBeNull();
    expect(document.activeElement).toBe(button("Tue"));
  });

  it("goes when the caller drops the point, without asking to close", async () => {
    onClose.mockClear();
    const { user } = mount(<Chart />);
    await user.tab();
    await pass(SETTLE);
    act(() => button("End").focus());
    await pass(SETTLE);
    expect(readout()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
