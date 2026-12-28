// @vitest-environment jsdom
/**
 * **View run** in a message's menu, on the real App and MockApi: there only
 * when the message names its run (`flags.run`), and it opens that run by the
 * click rule.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const byText = (t: string) => [...screen.getByRole("log", { name: "Messages" }).querySelectorAll<HTMLElement>("article")].find((a) => a.textContent?.includes(t));
const more = (t: string) => within(byText(t)!).queryByRole("button", { name: "More actions" });

async function ready() {
  const api = new MockApi();
  const app = mountApp(api);
  await eventually(() => expect(byText("Hello, I am")).toBeTruthy());
  const say = async (sender: string, text: string, flags?: Record<string, unknown>) => {
    act(() => void api.say(1, sender, text, { flags }));
    await eventually(() => expect(byText(text)).toBeTruthy());
  };
  const viewRun = async (t: string) => {
    await app.user.click(more(t)!);
    return screen.findByRole("menuitem", { name: "View run" });
  };
  return { app, say, viewRun };
}

describe("View run", () => {
  it("is absent without a run id: an older server's message, a person's, a value that is no id", async () => {
    const { app, say } = await ready();
    expect(more("Hello, I am")).toBeNull();
    for (const [i, run] of [null, "7", 0, -1, 1.5, {}].entries()) {
      await say("bot:cos", `odd value ${i}`, { run });
      expect(more(`odd value ${i}`)).toBeNull();
    }
    await say("owner", "from a person");
    await app.user.click(more("from a person")!);
    await screen.findByRole("menuitem", { name: "Edit" });
    expect(screen.queryByRole("menuitem", { name: "View run" })).toBeNull();
  });

  it("opens the run that wrote the message in the preview, not the chat's latest", async () => {
    const { app, say, viewRun } = await ready();
    await say("bot:cos", "The first answer.", { run: 7 });
    await say("bot:cos", "The second answer.", { run: 9 });
    await app.user.click(await viewRun("The first answer."));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "run", source: "bot", runId: 7 }));
    expect(document.querySelectorAll('[data-widget-id="axe.run"]')).toHaveLength(0);
  });

  it("opens a pane with ⌘ and a tab with ⌘⇧", async () => {
    const { app, say, viewRun } = await ready();
    await say("bot:cos", "The answer.", { run: 7 });
    fireEvent.click(await viewRun("The answer."), { metaKey: true });
    await eventually(() => expect(document.querySelectorAll('[data-widget-id="axe.run"]')).toHaveLength(1));
    expect(app.hud.getState().preview).toBeNull();
    fireEvent.click(await viewRun("The answer."), { metaKey: true, shiftKey: true });
    await eventually(() => expect(document.querySelectorAll('[role="tab"][data-tab-id]')).toHaveLength(2));
    expect(app.hud.getState().preview).toBeNull();
  });
});
