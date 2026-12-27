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
  docFromCanonicalDraft,
  serializeDoc,
} from "./components/mention-schema";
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
  it("ships /thread, /cancel and /onboard in DEFAULT_SLASH_COMMANDS", () => {
    expect(DEFAULT_SLASH_COMMANDS.commands.map((c) => c.name)).toEqual(["thread", "cancel", "onboard"]);
  });

  it("runs /cancel for /stop too, and lists only /cancel", () => {
    const cancel = DEFAULT_SLASH_COMMANDS.get("cancel");
    expect(cancel).toBeDefined();
    expect(resolveSlashCommand(DEFAULT_SLASH_COMMANDS, "/stop")?.descriptor).toBe(cancel);
    for (const inThread of [false, true]) {
      const ctx = { variant: inThread ? ("thread" as const) : ("primary" as const), canThread: !inThread, inThread };
      expect(matchSlashCommands(DEFAULT_SLASH_COMMANDS, "stop", ctx)).toEqual([{ descriptor: cancel, availability: { available: true } }]);
    }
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

    // Tab selects `/ping` -> renders a `/ping` pill without sending yet.
    fireEvent.keyDown(ed, { key: "Tab" });
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeNull());
    expect(executed).not.toHaveBeenCalled();
    expect(ed.querySelector('[data-slash-command="ping"]')).toBeTruthy();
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
    // The others only mention it ("th"e bot).
    expect(matches.map((m) => m.descriptor.name)).toEqual(["thread", "cancel", "onboard"]);
    expect(matches[0]?.availability).toEqual({ available: true });

    const inThreadMatches = matchSlashCommands(DEFAULT_SLASH_COMMANDS, "", {
      variant: "thread",
      canThread: false,
      inThread: true,
    });
    expect(inThreadMatches.find((m) => m.descriptor.name === "thread")?.availability).toEqual({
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

    // Typing `/` opens the picker; Enter picks `/thread`, inserts `/thread ` and sends nothing empty.
    await app.user.click(primaryComposer());
    await app.user.type(primaryComposer(), "/");
    await eventually(() => {
      const opts = document.querySelectorAll('[data-slash-picker="true"] [role="option"]');
      expect([...opts].map((o) => o.getAttribute("data-slash-option"))).toEqual(["thread", "cancel", "onboard"]);
    });
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeNull());
    expect(primaryComposer().querySelector('[data-slash-command="thread"]')).toBeTruthy();
    expect(primaryComposer().querySelector('[data-slash-command="thread"] svg')).toBeTruthy();
    expect(primaryComposer().querySelector('[data-slash-command="thread"]')?.textContent).toBe("/thread");
    expect(composerValue(primaryComposer())).toBe("/thread ");
    expect(startThreads(api)).toHaveLength(0);
    expect(sendMessages(api)).toHaveLength(0);

    // Pressing Enter on bare `/thread` pill prompts for a message, keeps focus & pill, and sends nothing empty.
    await app.user.keyboard("{Enter}");
    await eventually(() => {
      expect(screen.getByText(/Type a message after \/thread/)).toBeTruthy();
    });
    expect(primaryComposer().querySelector('[data-slash-command="thread"]')).toBeTruthy();
    expect(document.activeElement).toBe(primaryComposer());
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
    expect(startThreads(api)[0].text).not.toContain("/thread");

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

  it("pillifies typed /thread + space and /thread + newline, supports atomic Backspace and Undo/Redo, and never pillifies partial, mid-message, unknown, or unavailable commands", async () => {
    const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
    const MOD_KEY = IS_MAC ? { metaKey: true } : { ctrlKey: true };
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    const ed = primaryComposer();
    await app.user.click(ed);

    // Partial typing `/thread` (no space yet) stays editable plain text with picker open.
    await app.user.type(ed, "/thread");
    expect(ed.querySelector('[data-slash-command="thread"]')).toBeNull();
    await eventually(() => expect(document.querySelector('[data-slash-picker="true"]')).toBeTruthy());

    // Typing space converts leading `/thread ` into the pill without losing subsequent characters.
    await app.user.keyboard(" ");
    await eventually(() => expect(ed.querySelector('[data-slash-command="thread"]')).toBeTruthy());
    expect(document.querySelector('[data-slash-picker="true"]')).toBeNull();
    expect(composerValue(ed)).toBe("/thread ");

    // Backspace immediately after the pill removes it atomically in one step.
    fireEvent.keyDown(ed, { key: "Backspace" });
    expect(ed.querySelector('[data-slash-command="thread"]')).toBeNull();
    expect(composerValue(ed)).toBe("");

    // Undo restores the pill; Redo removes it again.
    fireEvent.keyDown(ed, { key: "z", ...MOD_KEY });
    expect(ed.querySelector('[data-slash-command="thread"]')).toBeTruthy();
    expect(composerValue(ed)).toBe("/thread ");
    fireEvent.keyDown(ed, { key: "z", ...MOD_KEY, shiftKey: true });
    expect(ed.querySelector('[data-slash-command="thread"]')).toBeNull();
    expect(composerValue(ed)).toBe("");

    // Typing `/thread hello` converts `/thread ` to a pill without losing subsequent characters.
    await app.user.type(ed, "/thread hello");
    await eventually(() => expect(ed.querySelector('[data-slash-command="thread"]')).toBeTruthy());
    expect(composerValue(ed)).toBe("/thread hello");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(startThreads(api)).toHaveLength(1));
    expect(startThreads(api)[0]?.text).toBe("hello");
    await eventually(() => expect(composerValue(ed)).toBe(""));

    // Typing `/thread` followed by Shift+Enter (newline) converts `/thread` to a pill on line 1.
    await app.user.type(ed, "/thread");
    fireEvent.keyDown(ed, { key: "Enter", shiftKey: true });
    await eventually(() => expect(ed.querySelector('[data-slash-command="thread"]')).toBeTruthy());
    await app.user.keyboard("second line");
    expect(composerValue(ed)).toBe("/thread\nsecond line");

    // Clear and verify unknown commands, paths, comments, and mid-message `/thread ` never pillify.
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(startThreads(api)).toHaveLength(2));
    expect(startThreads(api)[1]?.text).toBe("second line");
    await eventually(() => expect(composerValue(ed)).toBe(""));

    for (const raw of ["/foo bar", "/usr/bin/env ", "// comment ", "say /thread later"]) {
      await app.user.click(ed);
      await app.user.type(ed, raw);
      expect(ed.querySelector("[data-slash-command]")).toBeNull();
      await app.user.keyboard("{Enter}");
      await eventually(() => expect(composerValue(ed)).toBe(""));
    }

    // Inside an existing thread composer, typing `/thread ` never pillifies.
    await eventually(() => expect(threadComposer()).toBeTruthy());
    await app.user.click(threadComposer());
    await app.user.type(threadComposer(), "/thread nested");
    expect(threadComposer().querySelector("[data-slash-command]")).toBeNull();
  });

  it("restores /thread drafts as a pill across reload/draft hydration when available, and keeps plain text when unavailable", async () => {
    const api = new MockApi();
    // Seed a persisted draft starting with `/thread ` on chat 1 (direct chat).
    await api.setDraft(1, "/thread Persisted thread draft");
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());
    await eventually(() =>
      expect(primaryComposer().querySelector('[data-slash-command="thread"]')).toBeTruthy(),
    );
    expect(composerValue(primaryComposer())).toBe("/thread Persisted thread draft");

    // Submitting the restored draft sends `startThread` without leaking `/thread`.
    await app.user.click(primaryComposer());
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(startThreads(api)).toHaveLength(1));
    expect(startThreads(api)[0]?.text).toBe("Persisted thread draft");
  });

  it("round-trips /thread drafts with inline @ mentions and newlines losslessly through serializeDoc/docFromCanonicalDraft", () => {
    const withMention = {
      text: "/thread check task:412 please",
      mentions: [{ offset: 14, length: 8, kind: "task" as const, id: "412" }],
    };
    const doc = docFromCanonicalDraft(withMention, {
      canPillifySlashCommand: (name) => name === "thread",
    });
    expect(doc.firstChild?.firstChild?.type.name).toBe("slashCommand");
    expect(doc.firstChild?.firstChild?.attrs.name).toBe("thread");
    expect(serializeDoc(doc)).toEqual({
      text: "/thread check task:412 please",
      refs: ["task:412"],
      mentions: [{ offset: 14, length: 8, kind: "task", id: "412" }],
      mentionCount: 1,
    });

    // When unavailable, stays plain text and still preserves mention nodes.
    const plainDoc = docFromCanonicalDraft(withMention, {
      canPillifySlashCommand: () => false,
    });
    expect(plainDoc.firstChild?.firstChild?.isText).toBe(true);
    expect(serializeDoc(plainDoc).text).toBe("/thread check task:412 please");
    expect(serializeDoc(plainDoc).refs).toEqual(["task:412"]);

    // Newline separator round-trips losslessly.
    const multiline = { text: "/thread\nsecond line", mentions: [] };
    const multiDoc = docFromCanonicalDraft(multiline, {
      canPillifySlashCommand: (name) => name === "thread",
    });
    expect(multiDoc.firstChild?.firstChild?.type.name).toBe("slashCommand");
    expect(serializeDoc(multiDoc).text).toBe("/thread\nsecond line");
  });
});

describe("/cancel", () => {
  const stops = (api: MockApi) => api.calls.filter((c) => c.method === "stopRun").map((c) => c.args[0]);
  const status = (ed: HTMLElement) => ed.closest('[data-control="composer"]')?.querySelector('[role="status"]')?.textContent ?? null;
  const alert = (ed: HTMLElement) => ed.closest('[data-control="composer"]')?.querySelector('[role="alert"]')?.textContent ?? null;

  async function open(chat: "working" | "idle") {
    const api = new MockApi();
    api.chats[0] = { ...api.chats[0], status: chat };
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());
    const ed = primaryComposer();
    await app.user.click(ed);
    return { api, app, ed, chatId: api.chats[0].id };
  }

  it("is picked from the list and stops this chat's run, sending nothing", async () => {
    const { api, app, ed, chatId } = await open("working");
    await app.user.type(ed, "/can");
    await eventually(() => expect(document.querySelector('[data-slash-option="cancel"]')).toBeTruthy());
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(ed.querySelector('[data-slash-command="cancel"]')).toBeTruthy());
    expect(stops(api)).toEqual([]);
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(status(ed)).toBe("Run cancelled"));
    expect(composerValue(ed)).toBe("");
    expect(stops(api)).toEqual([chatId]);
    expect(sendMessages(api)).toEqual([]);
    expect(startThreads(api)).toEqual([]);
  });

  it("/stop does the same, and says when nothing is running", async () => {
    const { api, app, ed, chatId } = await open("idle");
    await app.user.type(ed, "/stop ");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(status(ed)).toBe("Nothing is running here"));
    expect(composerValue(ed)).toBe("");
    expect(stops(api)).toEqual([chatId]);
    expect(sendMessages(api)).toEqual([]);
  });

  it("with text after it shows a hint, keeps the text and stops nothing", async () => {
    const { api, app, ed } = await open("working");
    await app.user.type(ed, "/cancel and do this");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(status(ed)).toContain("Send /cancel on its own"));
    expect(composerValue(ed)).toBe("/cancel and do this");
    expect(stops(api)).toEqual([]);
    expect(sendMessages(api)).toEqual([]);
  });

  it("shows a failed call and keeps the text", async () => {
    const { api, app, ed } = await open("working");
    api.failing.set("stopRun", { status: 0, error: "the server is unreachable" });
    await app.user.type(ed, "/cancel ");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(alert(ed)).toContain("unreachable"));
    expect(composerValue(ed)).toBe("/cancel ");
    expect(status(ed)).toBeNull();
    expect(sendMessages(api)).toEqual([]);
  });

  it("stays picked when the list opens under a mouse at rest", async () => {
    const { app, ed } = await open("working");
    await app.user.type(ed, "/can");
    const option = (name: string) => document.querySelector(`[data-slash-option="${name}"]`)!;
    await eventually(() => expect(option("onboard")).toBeTruthy());
    fireEvent.mouseOver(option("onboard"));
    expect(option("cancel").getAttribute("aria-selected")).toBe("true");
    fireEvent.mouseMove(option("onboard"));
    expect(option("onboard").getAttribute("aria-selected")).toBe("true");
  });

  it("in a thread stops the thread's run, not its chat's", async () => {
    const { api, app, ed, chatId } = await open("working");
    await app.user.type(ed, "/thread Look into it");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(threadComposer()).toBeTruthy());
    const thread = api.chats.find((c) => c.kind === "thread" && c.title.includes("Look into it"))!;
    thread.status = "working";
    await app.user.click(threadComposer());
    await app.user.type(threadComposer(), "/cancel ");
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(status(threadComposer())).toBe("Run cancelled"));
    expect(stops(api)).toEqual([thread.id]);
    expect(thread.id).not.toBe(chatId);
    expect(api.chats.find((c) => c.id === chatId)?.status).toBe("working");
    expect(sendMessages(api)).toEqual([]);
  });
});
