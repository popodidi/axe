// @vitest-environment jsdom
import { within } from "@testing-library/react";
import { expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

it("shows readable text without actions for a plain or incomplete retro", async () => {
  const api = new MockApi();
  api.say(1, "bot:cos", "Weekly retro — choose a release window");
  api.say(1, "bot:cos", "Weekly retro — review the dashboard", { flags: { retro: { items: [{}] } } });
  mountApp(api);
  await eventually(() => {
    const messages = [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] article')]
      .filter((a) => a.textContent?.includes("Weekly retro"));
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(within(message).queryByRole("region", { name: "Weekly retro" })).toBeNull();
      expect(within(message).queryByRole("button", { name: "Needed" })).toBeNull();
    }
  });
});
