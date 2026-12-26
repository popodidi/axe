// @vitest-environment jsdom
/**
 * Telemetry in the window: the notice, the question about Usage and when it
 * may come, the Privacy page and the report dialog. The rules behind them are
 * Main's (main/telemetry/privacy.test.ts).
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFT_TYPE, NOTICE, WORDINGS } from "../shared/privacy";
import { EMPTY_RC_DRIVE } from "../shared/rc";
import { MockApi } from "../test/mock-api";
import { mountApp, settle } from "../test/render";
import { openSettings } from "../test/settings";

/** A version with an address, whose user was not asked yet. */
function asks(more: Partial<MockApi["privacyState"]> = {}) {
  const api = new MockApi();
  api.privacyState = { ...api.privacyState, blocked: null, canSend: true, notice: true, question: { wording: 1, again: false }, ...more };
  return api;
}
const told = (api: MockApi) => api.calls.filter((c) => c.method === "privacy.told").map((c) => c.args[0]);

describe("the question about Usage", () => {
  let ahead = 0;
  beforeEach(() => {
    ahead = 0;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  /** `ms` later, with the window's own checks on the way. */
  const later = async (ms: number) => {
    ahead += ms;
    await act(async () => void vi.advanceTimersByTime(ms));
    await settle();
  };
  const dialog = () => screen.queryByRole("dialog", { name: WORDINGS[0][0] });

  async function open(api: MockApi, chat = 1) {
    const app = mountApp(api);
    await settle();
    await act(async () => app.hud.setState({ chatId: chat }));
    await settle();
    return app;
  }

  it("comes once it is quiet after a bot's answer, with the notice, and both answers alike", async () => {
    const api = asks();
    await open(api);
    expect(dialog()).toBeNull();
    await later(5000);
    expect(dialog()).toBeNull();
    await later(7000);
    const d = dialog()!;
    expect(told(api)).toEqual(["shown"]);
    expect(d.textContent).toContain(WORDINGS[0][1]);
    expect(d.textContent).toContain(NOTICE);
    expect(d.textContent).toContain("Never sent:");
    expect(d.textContent).toContain("Agent run finished");
    const [yes, no] = ["Share usage", "No thanks"].map((name) => within(d).getByRole("button", { name }));
    // One of them is not smaller, and neither is what Enter presses.
    const shape = (b: HTMLElement) => [...b.classList].filter((c) => !/primary|secondary/i.test(c)).sort();
    expect(shape(yes)).toEqual(shape(no));
    expect(yes.dataset.size).toBe(no.dataset.size);
    expect([yes, no]).not.toContain(document.activeElement);
    expect(d.textContent).not.toMatch(/daily/i);
  });

  it.each([["Share usage", "yes", true], ["No thanks", "no", false]] as const)("%s is one press", async (name, answer, usage) => {
    const api = asks();
    const { user } = await open(api);
    await later(12_000);
    await user.click(within(dialog()!).getByRole("button", { name }));
    expect(told(api)).toEqual(["shown", answer]);
    expect(api.privacyState.usage).toBe(usage);
    await waitFor(() => expect(dialog()).toBeNull());
    await later(60_000);
    expect(dialog()).toBeNull();
  });

  it("closing it is not a No", async () => {
    const api = asks();
    const { user } = await open(api);
    await later(12_000);
    await user.keyboard("{Escape}");
    expect(told(api)).toEqual(["shown", "closed"]);
  });

  it("never comes while someone types, or with something written and not sent", async () => {
    const api = asks();
    await open(api);
    for (let i = 0; i < 4; i++) {
      await later(6000);
      fireEvent.keyDown(document.body, { key: "a" });
    }
    expect(dialog()).toBeNull();
    const box = screen.getAllByRole("textbox")[0];
    await act(async () => {
      box.textContent = "half a sentence";
      fireEvent.input(box);
    });
    await settle();
    await later(20_000);
    expect(dialog()).toBeNull();
  });

  it("never comes while an agent works, before a bot's answer, over a dialog or in the background", async () => {
    const busy = asks();
    busy.chats.find((c) => c.id === 1)!.status = "working";
    await open(busy);
    await later(20_000);
    expect(dialog()).toBeNull();

    const mine = asks();
    mine.say(1, "owner", "And now?");
    await open(mine);
    await later(20_000);
    expect(dialog()).toBeNull();

    const over = asks();
    const { user } = await open(over);
    await openSettings(user);
    await later(20_000);
    expect(dialog()).toBeNull();

    vi.mocked(document.hasFocus).mockReturnValue(false);
    await open(asks());
    await later(20_000);
    expect(dialog()).toBeNull();
  });

  it("never comes while a task runs", async () => {
    const api = asks();
    api.runs = [{ id: 7, task_id: 42, live: true, started_at: "2026-12-15T09:00:00Z" } as never];
    await open(api);
    await later(20_000);
    expect(dialog()).toBeNull();
  });

  it("does not come when someone begins to type while it is looked up", async () => {
    const api = asks();
    await open(api);
    const state = api.privacy.state;
    let go = () => {};
    api.privacy.state = async () => (await new Promise<void>((r) => (go = r)), state());
    await later(12_000);
    fireEvent.keyDown(document.body, { key: "a" });
    go();
    await settle();
    expect(dialog()).toBeNull();
    api.privacy.state = state;
    await later(12_000);
    expect(dialog()).toBeTruthy();
  });

  it("never comes while an agent drives the window", async () => {
    const api = asks();
    vi.spyOn(api, "getRcDrive").mockResolvedValue({ ...EMPTY_RC_DRIVE, driver: { bot: "cos", state: "driving" } } as never);
    await open(api);
    await later(20_000);
    expect(dialog()).toBeNull();
  });

  it("is not there where Usage cannot be turned on: only the notice, once", async () => {
    const api = asks({ question: null, serverMax: "basic" });
    const { user } = await open(api);
    const card = await screen.findByTestId("privacy-notice");
    expect(card.textContent).toContain(NOTICE);
    expect(told(api)).toEqual(["notice"]);
    await user.click(within(card).getByRole("button", { name: "OK" }));
    await later(20_000);
    expect(screen.queryByTestId("privacy-notice")).toBeNull();
    expect(dialog()).toBeNull();
  });

  it("says and asks nothing in a version without an address", async () => {
    const api = new MockApi();
    await open(api);
    await later(20_000);
    expect(dialog()).toBeNull();
    expect(screen.queryByTestId("privacy-notice")).toBeNull();
    expect(told(api)).toEqual([]);
  });
});

describe("the setup", () => {
  it("says what Axe sends, and Change opens the switches", async () => {
    const api = new MockApi(new Map(), false);
    api.privacyState = { ...api.privacyState, blocked: null, canSend: true, notice: true, question: { wording: 2, again: false } };
    const { user } = mountApp(api);
    // On the screen with the button that starts the sign-in.
    await user.click(await screen.findByRole("button", { name: /^ChatGPT/ }));
    const line = await screen.findByTestId("setup-notice");
    expect(line.textContent).toContain(NOTICE);
    await waitFor(() => expect(told(api)).toEqual(["notice"]));
    expect(screen.queryByTestId("privacy-notice")).toBeNull();
    await user.click(within(line).getByRole("button", { name: "Change" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    expect(await within(settings).findByRole("switch", { name: "Usage" })).toBeTruthy();
  });

  it("says nothing that is not true", async () => {
    const api = new MockApi(new Map(), false);
    mountApp(api);
    await settle();
    expect(screen.queryByTestId("setup-notice")).toBeNull();
  });
});

describe("the Privacy page", () => {
  const page = async (api: MockApi) => {
    const { user } = mountApp(api);
    return { user, d: await openSettings(user, "Privacy") };
  };
  const box = (d: HTMLElement, name: string) => within(d).findByRole<HTMLInputElement>("switch", { name });

  it("changes each switch, and Usage goes with the version check", async () => {
    const api = asks({ usage: true });
    const { user, d } = await page(api);
    await user.click(await box(d, "Agents can send sanitized reports"));
    expect(api.privacyState.reports).toBe(true);
    await user.click(await box(d, "Version check and crash reports"));
    expect(api.privacyState).toMatchObject({ basic: false, usage: false });
    const usage = await box(d, "Usage");
    await waitFor(() => expect(usage.disabled).toBe(true));
    expect((await box(d, "Agents can send sanitized reports")).disabled).toBe(true);
    expect(d.textContent).toContain("counts active installs");
    expect(d.textContent).not.toMatch(/daily/i);
  });

  it("says whose limit it is", async () => {
    const { user, d } = await page(asks({ serverMax: "basic", usage: true }));
    const usage = await box(d, "Usage");
    expect(usage.checked).toBe(false);
    expect(d.textContent).toContain("The admin of a server you use turned this off");
    await user.click(usage);
    expect(usage.checked).toBe(false);
  });

  it("says plainly that this version sends nothing", async () => {
    const { d } = await page(new MockApi());
    expect((await within(d).findByTestId("privacy-blocked")).textContent).toContain("nothing leaves this Mac");
    expect(d.textContent).toContain("Never");
  });

  it("shows what is recorded, and the list of this build", async () => {
    const api = asks();
    const link = vi.spyOn(api, "openExternal");
    const { user, d } = await page(api);
    await user.click(await within(d).findByRole("button", { name: /See what is sent/ }));
    expect(link).toHaveBeenCalledWith("https://github.com/popodidi/axe/tree/v0.18.0/telemetry");
    await user.click(within(d).getAllByRole("button", { name: "View" })[0]);
    expect((await screen.findByRole("dialog", { name: "Recorded on this Mac" })).textContent).toContain("pane=chat");
  });

  it("lists every report with its code; a failed one can be sent again", async () => {
    const api = asks();
    const base = { at: 1766800000, by: null, report: { text: "It hangs" } };
    api.keptReports = [
      { ...base, code: "AX-2222", title: "It hangs", sent: "person", sentAt: null, failed: "Axe could not reach the server" },
      { ...base, code: "AX-3333", title: "Slow, chat", sent: "automatic", sentAt: 1766800000, failed: null },
      { ...base, code: "AX-4444", title: "A draft", sent: "agent", by: "cos", sentAt: null, failed: null },
    ];
    const { user, d } = await page(api);
    await within(d).findByText(/AX-2222/);
    expect(d.textContent).toContain("Not sent. Axe could not reach the server · ");
    expect(d.textContent).toMatch(/Sent by an agent .* AX-3333/);
    expect(d.textContent).toContain("Draft by cos");
    await user.click(within(d).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(d).queryByRole("button", { name: "Retry" })).toBeNull());
    await user.click(within(d).getByRole("button", { name: "Delete AX-3333" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(d.textContent).not.toContain("AX-3333"));
  });
});

describe("a problem report", () => {
  const dialog = () => screen.findByRole("dialog", { name: "Report a problem" });
  const tick = (d: HTMLElement, name: RegExp) => within(d).getByRole<HTMLInputElement>("checkbox", { name });

  it("of a person starts empty, with the safe parts only", async () => {
    const api = asks({ notice: false, question: null });
    api.reportParts.screenshot = "data:image/png;base64,AA==";
    const { user } = mountApp(api);
    await settle();
    act(() => api.menuReport());
    const d = await dialog();
    expect(d.textContent).toContain("Nothing is sent until you press Send.");
    expect([/App and system/, /Last hour/, /Error messages/, /Screenshot/].map((n) => tick(d, n).checked)).toEqual([true, true, false, false]);
    expect(tick(d, /Let agents send/).checked).toBe(false);
    const send = within(d).getByRole<HTMLButtonElement>("button", { name: "Send report" });
    expect(send.disabled).toBe(true);
    await user.click(within(d).getByRole("button", { name: "View error messages" }));
    expect(d.textContent).toContain("path hidden");
    await user.type(within(d).getByRole("textbox", { name: /What happened/ }), "It hangs");
    await user.click(tick(d, /Last hour/));
    await user.click(send);
    expect(api.calls.find((c) => c.method === "privacy.finish")!.args).toEqual([{ id: "00", text: "It hangs", parts: ["system"] }, true]);
    expect((await screen.findByRole("dialog", { name: "Report sent" })).textContent).toContain("AX-7K2M");
  });

  it("that failed says so, is kept, and offers Retry", async () => {
    const api = asks({ notice: false, question: null });
    api.sendFails = "Axe could not reach the server";
    const { user } = mountApp(api);
    await settle();
    act(() => api.menuReport());
    const d = await dialog();
    await user.type(within(d).getByRole("textbox", { name: /What happened/ }), "It hangs");
    await user.click(within(d).getByRole("button", { name: "Send report" }));
    expect((await within(d).findByRole("alert")).textContent).toMatch(/not sent: Axe could not reach the server.*draft AX-7K2M/);
    // It is a draft now, not the start of the next report.
    await user.type(within(d).getByRole("textbox", { name: /What happened/ }), "!");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => api.menuReport());
    expect(within(await dialog()).getByRole<HTMLTextAreaElement>("textbox", { name: /What happened/ }).value).toBe("");
  });

  it("goes out with Retry", async () => {
    const api = asks({ notice: false, question: null });
    api.sendFails = "Axe could not reach the server";
    const { user } = mountApp(api);
    await settle();
    act(() => api.menuReport());
    const d = await dialog();
    await user.type(within(d).getByRole("textbox", { name: /What happened/ }), "It hangs");
    await user.click(within(d).getByRole("button", { name: "Send report" }));
    await within(d).findByRole("button", { name: "Retry" });
    api.sendFails = null;
    await user.click(within(d).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("dialog", { name: "Report sent" })).toBeTruthy();
  });

  it("cannot be sent without an address: keep or copy it", async () => {
    const api = new MockApi();
    const { user } = mountApp(api);
    await settle();
    act(() => api.menuReport());
    const d = await dialog();
    await within(d).findByRole("button", { name: "Keep as draft" });
    expect(within(d).queryByRole("button", { name: /Send/ })).toBeNull();
    const text = within(d).getByRole("textbox", { name: /What happened/ });
    await user.clear(text);
    await user.type(text, "It hangs");
    await user.click(within(d).getByRole("button", { name: "Copy report" }));
    expect(api.clipboard[0]).toContain("It hangs");
    expect(api.clipboard[0]).toContain("Axe 0.18.0");
    // Not ticked, so not in it.
    expect(api.clipboard[0]).not.toContain("ENOENT");
    await user.click(within(d).getByRole("button", { name: "Keep as draft" }));
    expect(api.calls.find((c) => c.method === "privacy.finish")!.args[1]).toBe(false);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Report a problem" })).toBeNull());
  });

  it("text that was not sent is there next time", async () => {
    const api = asks({ notice: false, question: null });
    const { user } = mountApp(api);
    await settle();
    act(() => api.menuReport());
    const d = await dialog();
    await user.type(within(d).getByRole("textbox", { name: /What happened/ }), "Half a rep");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => api.menuReport());
    expect(within(await dialog()).getByRole<HTMLTextAreaElement>("textbox", { name: /What happened/ }).value).toBe("Half a rep");
  });

  it("of an agent waits in the chat for Review, and never opens over someone's writing", async () => {
    const api = asks({ notice: false, question: null });
    api.reportParts = { ...api.reportParts, text: "The pane hangs", agent: true, ticked: ["system", "activity", "errors"] };
    const files = [{ sha256: "b".repeat(64), name: "problem-report.json", mime: DRAFT_TYPE, size: 40 }];
    api.say(1, "bot:cos", "I prepared a problem report about Axe.", { attachments: files });
    api.say(1, "owner", "not a bot", { attachments: [{ ...files[0], sha256: "c".repeat(64) }] });
    const { user, hud } = mountApp(api);
    await settle();
    await act(async () => hud.setState({ chatId: 1 }));
    const cards = await screen.findAllByTestId("report-card");
    expect(cards).toHaveLength(1);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(within(cards[0]).getByRole("button", { name: "Review" }));
    const d = await dialog();
    expect(d.textContent).toContain("cos prepared this report.");
    expect(tick(d, /Error messages/).checked).toBe(true);
    expect(tick(d, /Error messages/)).toBeTruthy();
    expect(api.calls.find((c) => c.method === "privacy.open")!.args).toEqual([{ blob: "b".repeat(64), by: "cos" }]);
  });

  it("can start from search", async () => {
    const api = asks({ notice: false, question: null });
    const { user, hud } = mountApp(api);
    await settle();
    await act(async () => hud.getState().setCmdk(true));
    await user.type(await screen.findByRole("combobox"), "report");
    await user.click(await screen.findByText("Report a problem"));
    expect(await dialog()).toBeTruthy();
  });
});
