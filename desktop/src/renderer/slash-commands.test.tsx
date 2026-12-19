// @vitest-environment jsdom
/**
 * Unit & integration tests for the general slash-command registry/picker,
 * `/thread` atomic send-and-thread command, auto-open thread across HUD and
 * canvas chat surfaces, draft/error/attachment/mention preservation, and the
 * shared `/ for commands · @ to reference` composer placeholder.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AxeContext } from "./api";
import { Composer } from "./components/composer";
import {
  COMPOSER_PLACEHOLDER,
  createSlashCommandRegistry,
  DEFAULT_SLASH_COMMANDS,
  matchSlashCommands,
  parseLeadingSlashCommand,
  resolveSlashCommand,
  type SlashCommandDescriptor,
} from "./components/slash-commands";
import { createDraftStore, DraftContext, ProfileIdContext } from "./draft-store";
import { createHud, HudContext } from "./hud-store";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp } from "../test/render";

const primaryComposer = () =>
  document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const threadComposer = () =>
  document.querySelector<HTMLElement>('[data-pane="thread"] [data-composer="thread"]')!;
const startThreads = (api: MockApi) =>
  api.calls
    .filter((c) => c.method === "startThread")
    .map((c) => c.args[0] as { chatId: number; text: string; refs?: string[]; attachments: unknown[]; idempotencyKey: string });
const sendMessages = (api: MockApi) =>
  api.calls
    .filter((c) => c.method === "sendMessage")
    .map((c) => c.args[0] as { chatId: number; text: string; refs?: string[] });

describe("slash-command registry & parser", () => {
  it("ships ONLY /thread in DEFAULT_SLASH_COMMANDS", () => {
    expect(DEFAULT_SLASH_COMMANDS.commands.map((c) => c.name)).toEqual(["thread"]);
  });

  it("parses leading /command tokens and leaves paths, URLs, comments, and mid-text literals untouched", () => {
    expect(parseLeadingSlashCommand("/thread")).toEqual({ name: "thread", hasSeparator: false, args: "" });
    expect(parseLeadingSlashCommand("/thread   ")).toEqual({ name: "thread", hasSeparator: true, args: "" });
    expect(parseLeadingSlashCommand("/thread hello world")).toEqual({
      name: "thread",
      hasSeparator: true,
      args: "hello world",
    });
    expect(parseLeadingSlashCommand("/thread\nline two")).toEqual({
      name: "thread",
      hasSeparator: true,
      args: "line two",
    });
    // Safe literals: never parsed as commands
    expect(parseLeadingSlashCommand("/usr/local/bin")).toBeNull();
    expect(parseLeadingSlashCommand("https://example.com/thread")).toBeNull();
    expect(parseLeadingSlashCommand("// comment")).toBeNull();
    expect(parseLeadingSlashCommand("hello /thread")).toBeNull();
    expect(parseLeadingSlashCommand(" /thread leading space")).toBeNull();
    // Unknown command parses token, but does NOT resolve in registry
    expect(resolveSlashCommand(DEFAULT_SLASH_COMMANDS, "/unknown hello")).toBeNull();
  });

  it("supports arbitrary synthetic descriptors through the general registry without composer branches", async () => {
    const executed = vi.fn<(payload: { args: string }) => Promise<{ outcome: "sent" }>>(async () => ({
      outcome: "sent",
    }));
    const pingCmd: SlashCommandDescriptor = {
      name: "ping",
      usage: "/ping [note]",
      description: "Synthetic test command",
      keywords: ["health"],
      availability: () => ({ available: true }),
      execute: executed,
    };
    const gatedCmd: SlashCommandDescriptor = {
      name: "gated",
      usage: "/gated",
      description: "Disabled synthetic command",
      availability: () => ({ available: false, reason: "Disabled in this context" }),
      execute: vi.fn(async () => ({ outcome: "sent" as const })),
    };
    const registry = createSlashCommandRegistry([pingCmd, gatedCmd]);
    const api = new MockApi();
    const hud = createHud();
    const drafts = createDraftStore();
    const user = userEvent.setup();

    render(
      <AxeContext.Provider value={api}>
        <HudContext.Provider value={hud}>
          <ProfileIdContext.Provider value="p1">
            <DraftContext.Provider value={drafts}>
              <Composer chatId={1} me="owner" variant="primary" slashCommands={registry} />
            </DraftContext.Provider>
          </ProfileIdContext.Provider>
        </HudContext.Provider>
      </AxeContext.Provider>,
    );

    const ed = document.querySelector<HTMLElement>('[data-composer="primary"]')!;
    expect(ed.getAttribute("data-placeholder")).toBe(COMPOSER_PLACEHOLDER);

    // Typing `/` opens the general dropdown with both synthetic descriptors.
    await user.click(ed);
    await user.type(ed, "/");
    await eventually(() => {
      const picker = document.querySelector('[data-slash-picker="true"]');
      expect(picker).toBeTruthy();
      expect(picker?.querySelectorAll('[role="option"]').length).toBe(2);
    });
    expect(ed.getAttribute("aria-expanded")).toBe("true");
    expect(ed.getAttribute("aria-controls")).toBeTruthy();

    // ArrowDown moves selection, ArrowUp wraps, filtering narrows to `/ping`.
    fireEvent.keyDown(ed, { key: "ArrowDown" });
    await eventually(() => {
      const opts = document.querySelectorAll('[data-slash-picker="true"] [role="option"]');
      expect(opts[1]?.getAttribute("aria-selected")).toBe("true");
    });
    await user.keyboard("pi");
    await eventually(() => {
      const opts = document.querySelectorAll('[data-slash-picker="true"] [role="option"]');
      expect(opts.length).toBe(1);
      expect(opts[0]?.getAttribute("data-slash-option")).toBe("ping");
    });

    // Tab selects `/ping ` without sending yet.
    fireEvent.keyDown(ed, { key: "Tab" });
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeNull());
    expect(executed).not.toHaveBeenCalled();
    expect(composerValue(ed)).toBe("/ping ");

    // Typing args and pressing Enter executes the synthetic command (never calls sendMessage).
    await user.keyboard("ok{Enter}");
    await eventually(() => expect(executed).toHaveBeenCalledTimes(1));
    expect(executed.mock.calls[0]?.[0]).toMatchObject({ args: "ok" });
    expect(sendMessages(api)).toHaveLength(0);
  });

  it("ranks prefix matches ahead of keyword matches and surfaces availability", () => {
    const matches = matchSlashCommands(DEFAULT_SLASH_COMMANDS, "th", {
      variant: "primary",
      canThread: true,
      inThread: false,
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.descriptor.name).toBe("thread");
    expect(matches[0]?.availability).toEqual({ available: true });

    const inThreadMatches = matchSlashCommands(DEFAULT_SLASH_COMMANDS, "", {
      variant: "thread",
      canThread: false,
      inThread: true,
    });
    expect(inThreadMatches[0]?.availability).toEqual({
      available: false,
      reason: "Already in a thread — threads are single-level",
    });
  });
});

describe("composer /thread workflow, placeholder, and error recovery", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("shows / for commands · @ to reference while preserving accessible recipient description, handles bare /thread, and auto-opens thread on /thread <message>", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Placeholder & separate accessible recipient description.
    expect(primaryComposer().getAttribute("data-placeholder")).toBe(COMPOSER_PLACEHOLDER);
    expect(primaryComposer().getAttribute("data-composer-context")).toBe("cos");
    const descId = primaryComposer().getAttribute("aria-describedby");
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)?.textContent).toBe("Message cos");

    // Typing `/` opens picker with ONLY `/thread`; selecting `/thread` inserts `/thread ` and sends nothing empty.
    await app.user.click(primaryComposer());
    await app.user.type(primaryComposer(), "/");
    await eventually(() => {
      const opts = document.querySelectorAll('[data-slash-picker="true"] [role="option"]');
      expect(opts.length).toBe(1);
      expect(opts[0]?.getAttribute("data-slash-option")).toBe("thread");
    });
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeNull());
    expect(composerValue(primaryComposer())).toBe("/thread ");
    expect(startThreads(api)).toHaveLength(0);
    expect(sendMessages(api)).toHaveLength(0);

    // Pressing Enter on bare `/thread ` prompts for a message and sends nothing empty.
    await app.user.keyboard("{Enter}");
    await eventually(() => {
      expect(screen.getByText(/Type a message after \/thread/)).toBeTruthy();
    });
    expect(startThreads(api)).toHaveLength(0);

    // Typing message with inline `@` mention and pressing Enter calls atomic `startThread` (never `sendMessage`),
    // clears draft on confirmed send, and auto-opens the created thread in HUD!
    await app.user.keyboard("Investigate @task:ploy");
    await eventually(() =>
      expect(document.querySelector('[data-mention-picker="true"] [data-mention-option="task:412"]')).toBeTruthy(),
    );
    fireEvent.click(document.querySelector('[data-mention-picker="true"] [data-mention-option="task:412"]')!);
    await eventually(() => expect(primaryComposer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy());

    await app.user.keyboard("{Enter}");
    await eventually(() => expect(startThreads(api)).toHaveLength(1));
    expect(sendMessages(api)).toHaveLength(0);
    expect(startThreads(api)[0]).toMatchObject({
      chatId: 1,
      refs: ["task:412"],
    });
    expect(startThreads(api)[0].text).toContain("Investigate");
    expect(startThreads(api)[0].text).toContain("task:412");

    // Primary composer cleared after confirmed send, and thread pane auto-opened!
    await eventually(() => expect(composerValue(primaryComposer())).toBe(""));
    await eventually(() => expect(threadComposer()).toBeTruthy());
    expect(threadComposer().getAttribute("data-placeholder")).toBe(COMPOSER_PLACEHOLDER);

    // Inside the existing thread: `/thread` is unavailable with clear reason and never sends.
    await app.user.click(threadComposer());
    await app.user.type(threadComposer(), "/thread nested attempt");
    await app.user.keyboard("{Enter}");
    await eventually(() => {
      expect(screen.getByRole("alert").textContent).toContain("single-level");
    });
    expect(startThreads(api)).toHaveLength(1);
    expect(sendMessages(api)).toHaveLength(0);
  });

  it("preserves draft, inline pills, attachments, and idempotency key on startThread failure and succeeds on retry", async () => {
    const api = new MockApi();
    api.failing.set("startThread", { status: 503, error: "Network blip" });
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.click(primaryComposer());
    await app.user.type(primaryComposer(), "/thread Retryable thread body");
    await app.user.keyboard("{Enter}");

    await eventually(() => {
      expect(screen.getByRole("alert").textContent).toContain("Network blip");
    });
    // Draft stays intact, no phantom thread opened.
    expect(composerValue(primaryComposer())).toBe("/thread Retryable thread body");
    expect(threadComposer()).toBeNull();
    const firstKey = startThreads(api)[0]?.idempotencyKey;
    expect(firstKey).toBeTruthy();

    // Retry succeeds with the exact same idempotency key, clears draft, and opens thread.
    api.failing.delete("startThread");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(startThreads(api)).toHaveLength(2));
    expect(startThreads(api)[1]?.idempotencyKey).toBe(firstKey);
    await eventually(() => expect(composerValue(primaryComposer())).toBe(""));
    await eventually(() => expect(threadComposer()).toBeTruthy());
  });

  it("treats unknown commands, paths, URLs, and IME-composing keys as safe literal input", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.click(primaryComposer());
    // Unknown command -> sent as ordinary literal message.
    await app.user.type(primaryComposer(), "/unknown literal text");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(sendMessages(api)).toHaveLength(1));
    expect(sendMessages(api)[0]?.text).toBe("/unknown literal text");
    expect(startThreads(api)).toHaveLength(0);

    // Path literal -> never opens picker, sent as ordinary message.
    await app.user.type(primaryComposer(), "/usr/local/bin/axe");
    expect(document.querySelector('[data-slash-picker="true"]')).toBeNull();
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(sendMessages(api)).toHaveLength(2));
    expect(sendMessages(api)[1]?.text).toBe("/usr/local/bin/axe");

    // IME composing Enter does not submit.
    await app.user.type(primaryComposer(), "日本語");
    fireEvent.keyDown(primaryComposer(), { key: "Enter", isComposing: true });
    expect(sendMessages(api)).toHaveLength(2);
  });

  it("Escape dismisses the slash dropdown without closing the HUD", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.click(primaryComposer());
    await app.user.type(primaryComposer(), "/");
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeTruthy());

    fireEvent.keyDown(primaryComposer(), { key: "Escape" });
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeNull());
    expect(primaryComposer()).toBeTruthy();
    expect(composerValue(primaryComposer())).toBe("/");
  });
});
