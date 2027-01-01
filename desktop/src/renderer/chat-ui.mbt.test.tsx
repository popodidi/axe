// @vitest-environment jsdom
/**
 * Model-based test of the Desktop chat screen on the real shared client stack.
 *
 * Real `<App />` (`Hud`, `ChatSurface`, `ChatRail`, `MentionEditor`, ⌘K,
 * Preview Modal) -> real `HubIpcBridge` -> real `AxeDataHub` -> real
 * `ClientBridge` -> two servers driven by the shared Rust models in
 * `crates/axe-model` (`stage.rs` in WebAssembly).
 *
 * The UI model holds ONLY UI state (profile, form, lastExpanded, railCollapsed,
 * active chat, open thread or draft thread, threadFocus, reply quote, per-chat
 * drafts & cursor expectations, open layers, in-flight/failed sends and presses).
 * For everything the server knows (chats, messages, threads, archived status,
 * read-only status, decided presses) it asks the model server directly.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { Coverage, fc, mbtConfig, runMbt } from "@axe-os/ui/testing";
import type { ConnStatus } from "../shared/ipc";
import { COMMAND, SEED, composerValue, eventually, settle } from "../test/render";
import { App } from "./app";
import { DesktopChatHarness, TASK_LINK, type ProfileId } from "../test/chat-ui-harness";
import { createHud } from "./hud-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

type Form = "hidden" | "side" | "full";
type SavedUi = {
  form: Form;
  lastExpanded: "side" | "full";
  railCollapsed: boolean;
  chat: number;
  thread: number | null;
  threadFocus: boolean;
};

type UiModel = {
  profile: ProfileId;
  form: Form;
  lastExpanded: "side" | "full";
  railCollapsed: boolean;
  chat: number;
  thread: number | null;
  threadDraft: number | null;
  threadFocus: boolean;
  reply: { chat: number; messageId: number } | null;
  cmdk: boolean;
  preview: boolean;
  recording: boolean;
  conn: ConnStatus;
  target: boolean;
  panes: number;
  drafts: Map<string, string>;
  /** Saved UI state per profile (restored on profile switch / restart). */
  savedProfileUi: Map<ProfileId, SavedUi>;
  /** Draft text typed into an unsent draft thread (never persisted to disk). */
  draftThreadText: string;
  /** Chats whose restored draft cursor should be verified at end on next focus/type. */
  checkCursorEnd: boolean;
};

type MountedApp = ReturnType<typeof mountRealApp>;
type Real = { harness: DesktopChatHarness; app: MountedApp };

const config = mbtConfig({ cases: 60, seed: SEED });
const cov = new Coverage("desktop-chat-ui", {
  states: ["hidden", "side", "full", "thread", "thread_focus", "thread_draft", "cmdk", "preview", "recording", "blocked", "waiting"],
  transitions: [
    "esc",
    "toggle_visibility",
    "toggle_layout",
    "toggle_rail",
    "cmdk",
    "pick_chat",
    "open_thread",
    "open_other_bot_thread",
    "open_draft_thread",
    "toggle_thread_focus",
    "close_thread",
    "type",
    "send",
    "send_fail_retry",
    "send_deaf_socket",
    "send_late_switch",
    "reply",
    "cancel_reply",
    "rename_thread",
    "rename_sidebar",
    "archive_thread",
    "archive_sidebar",
    "press",
    "press_fail",
    "press_lost_retry",
    "preview",
    "canvas_link",
    "notification",
    "chat_notification",
    "record",
    "stop_voice",
    "switch_profile",
    "restart",
    "conn",
    "html",
  ],
  guards: ["press:single_submit", "draft_thread:reuses_empty", "thread_focus:keep_across_bots", "draft:cursor_at_end"],
  invariants: [
    "form",
    "layers",
    "thread_focus",
    "drafts_on_disk",
    "composer_and_cursor",
    "reply_chip",
    "readonly_no_composer",
    "thread_no_reply_action",
    "no_raw_html",
    "decided_press",
    "panes",
    "opens_once",
  ],
  faults: ["offline", "unauthorized", "client_too_old", "server_too_old", "reconnecting"],
});

const blocked = (m: UiModel) => ["unauthorized", "client_too_old", "server_too_old"].includes(m.conn);
const open = (m: UiModel) => m.form !== "hidden";
const surface = (m: UiModel) => open(m) && m.conn === "connected";
const hasThread = (m: UiModel) => m.thread !== null || m.threadDraft !== null;
const stateOf = (m: UiModel) =>
  m.target
    ? "waiting"
    : blocked(m)
      ? "blocked"
      : m.preview
        ? "preview"
        : m.cmdk
          ? "cmdk"
          : m.recording
            ? "recording"
            : m.threadDraft !== null
              ? "thread_draft"
              : m.threadFocus && m.form === "full" && m.thread !== null
                ? "thread_focus"
                : m.thread !== null
                  ? "thread"
                  : m.form;

const HTML = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script> **bold**';

function mountRealApp(harness: DesktopChatHarness) {
  cleanup();
  document.body.innerHTML = "";
  delete document.documentElement.dataset.theme;
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  const hud = createHud();
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={harness.api()} hud={hud} recorder={harness.mic} />);
  return { user, hud, ...view };
}

const hudEl = () => screen.getByTestId("hud");
const primaryComposer = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
const threadComposer = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="thread"] [data-composer="thread"]');
const threadPane = () => document.querySelector<HTMLElement>('[data-testid="hud"] [data-pane="thread"]');
const primaryArticle = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="hud"] [data-pane="primary"] article')].find((a) => a.textContent?.includes(text));
const threadArticle = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="hud"] [data-pane="thread"] article')].find((a) => a.textContent?.includes(text));

function isChatReadOnly(r: Real, profile: ProfileId, chatId: number): boolean {
  const c = r.harness.servers[profile].chat(chatId);
  if (!c) return false;
  return !c.members.some((mem) => mem.principal === "owner");
}

function isChatArchived(r: Real, profile: ProfileId, chatId: number): boolean {
  return Boolean(r.harness.servers[profile].chat(chatId)?.archived_at);
}

function expectedChatLabel(r: Real, profile: ProfileId, chatId: number): string {
  const c = r.harness.servers[profile].chat(chatId);
  if (!c) return "";
  const bots = c.members.filter((x) => x.principal.startsWith("bot:")).map((x) => x.principal.slice(4));
  if (!c.members.some((x) => x.principal === "owner") && bots.length >= 2) return `${bots[0]} ↔ ${bots[1]}`;
  return bots[0] ?? c.title ?? "";
}

/** Verifies the DOM selection cursor is at the end of `el`'s text (catches #924). */
async function expectCursorAtEnd(el: HTMLElement, expectedText: string) {
  if (!expectedText) return;
  await eventually(() => {
    const sel = window.getSelection();
    expect(sel).toBeTruthy();
    expect(sel!.anchorNode).toBeTruthy();
    expect(el.contains(sel!.anchorNode)).toBe(true);
    const range = document.createRange();
    range.selectNodeContents(el);
    range.setEnd(sel!.anchorNode!, sel!.anchorOffset);
    expect(range.toString()).toBe(expectedText);
  });
}

async function check(m: UiModel, r: Real) {
  const srv = r.harness.servers[m.profile];

  // 1. Companion form
  await eventually(() => expect(hudEl().dataset.form).toBe(m.form));
  cov.invariant("form");

  // 2. Layers
  await eventually(() => {
    expect(!!screen.queryByTestId("cmdk")).toBe(m.cmdk);
    expect(!!screen.queryByTestId("preview-modal")).toBe(m.preview);
    expect(!!screen.queryByTestId("voice-strip")).toBe(m.recording);
    if (!blocked(m)) expect(!!threadPane()).toBe(hasThread(m));
    expect(document.querySelectorAll("[data-axe-layer]").length).toBe(+m.cmdk + +m.preview + +m.recording + +(!blocked(m) && m.reply !== null));
  });
  cov.invariant("layers");

  // 3. Notifications & canvas panes
  expect(!!r.harness.openTarget).toBe(m.target);
  cov.invariant("opens_once");
  expect(document.querySelectorAll("[data-pane-id][data-widget-id]").length).toBe(m.panes);
  cov.invariant("panes");

  // 4. Drafts on disk match model (and draft-thread unsent text is never persisted)
  for (const c of srv.chats()) {
    const k = r.harness.draftKey(m.profile, c.id);
    expect(r.harness.drafts.get(k) ?? "").toBe(m.drafts.get(k) ?? "");
  }
  cov.invariant("drafts_on_disk");

  if (blocked(m)) {
    m.checkCursorEnd = false;
    await eventually(() => expect(within(hudEl()).queryByTestId("chat-surface")).toBeNull());
    return;
  }

  // 5. Active chat header
  const label = expectedChatLabel(r, m.profile, m.chat);
  if (label) {
    await eventually(() => expect(within(hudEl()).getByRole("button", { name: /^Switch chat/, hidden: true }).textContent).toContain(label));
  }

  // 6. Thread focus & rail collapsed invariants (#978)
  const surf = within(hudEl()).getByTestId("chat-surface");
  if (m.form === "full") {
    await eventually(() => expect(screen.getByTestId("chat-list-toggle").getAttribute("aria-pressed")).toBe(String(!m.railCollapsed)));
  }
  if (hasThread(m) && m.form === "full") {
    await eventually(() => expect(surf.hasAttribute("data-thread-focus")).toBe(m.threadFocus));
    const focusBtn = within(threadPane()!).queryByTestId("thread-focus-btn");
    expect(focusBtn).toBeTruthy();
    expect(focusBtn!.getAttribute("aria-pressed")).toBe(String(m.threadFocus));
  } else if (hasThread(m) && m.form === "side") {
    expect(within(threadPane()!).queryByTestId("thread-focus-btn")).toBeNull();
  }
  cov.invariant("thread_focus");

  // 7. Primary composer, draft, cursor (#924) and read-only invariant
  const ro = isChatReadOnly(r, m.profile, m.chat);
  if (ro) {
    expect(primaryComposer()).toBeNull();
    expect(screen.getByText(/Read-only view of bot-to-bot conversation/)).toBeTruthy();
  } else {
    const expectedDraft = m.drafts.get(r.harness.draftKey(m.profile, m.chat)) ?? "";
    await eventually(() => expect(composerValue(primaryComposer())).toBe(expectedDraft));
    if (m.checkCursorEnd && open(m) && !m.cmdk && !m.preview && !m.recording && !hasThread(m) && expectedDraft) {
      await expectCursorAtEnd(primaryComposer()!, expectedDraft);
      cov.guard("draft:cursor_at_end", true);
      m.checkCursorEnd = false;
    } else if (m.checkCursorEnd && open(m) && !m.cmdk && !m.preview && !m.recording && !hasThread(m) && !expectedDraft) {
      cov.guard("draft:cursor_at_end", false);
      m.checkCursorEnd = false;
    }
  }
  cov.invariant("readonly_no_composer");

  // 8. Thread pane invariants (composer, archived, no "Reply in thread")
  const tp = threadPane();
  if (tp) {
    expect([...tp.querySelectorAll("button")].some((b) => b.getAttribute("aria-label") === "Reply in thread")).toBe(false);
    if (m.thread !== null) {
      const archived = isChatArchived(r, m.profile, m.thread);
      if (archived) {
        expect(threadComposer()).toBeNull();
        expect(within(tp).getByTestId("thread-archived-badge")).toBeTruthy();
      } else {
        const expectedThreadDraft = m.drafts.get(r.harness.draftKey(m.profile, m.thread)) ?? "";
        await eventually(() => expect(composerValue(threadComposer())).toBe(expectedThreadDraft));
      }
    } else if (m.threadDraft !== null) {
      await eventually(() => expect(composerValue(threadComposer())).toBe(m.draftThreadText));
    }
  }
  cov.invariant("composer_and_cursor");
  cov.invariant("thread_no_reply_action");

  // 9. Reply chip invariant
  const primaryChip = document.querySelector('[data-pane="primary"] [data-testid="reply-chip"]');
  const threadChip = document.querySelector('[data-pane="thread"] [data-testid="reply-chip"]');
  if (m.reply === null) {
    expect(primaryChip).toBeNull();
    expect(threadChip).toBeNull();
  } else if (m.reply.chat === m.chat) {
    expect(primaryChip).toBeTruthy();
    expect(threadChip).toBeNull();
  } else if (m.reply.chat === m.thread) {
    expect(threadChip).toBeTruthy();
    expect(primaryChip).toBeNull();
  }
  cov.invariant("reply_chip");

  // 10. Decided bot-button press invariant (from server model truth)
  if (m.profile === "p1" && m.chat === r.harness.ids.p1.adaChat) {
    const decided = srv.decidedPress(m.chat, r.harness.ids.p1.adaRootWithButtons);
    await eventually(() => expect(primaryArticle("Hello from ada")).toBeTruthy());
    const art = primaryArticle("Hello from ada")!;
    const grp = within(art).getByRole("group", { name: "Bot actions", hidden: true });
    if (decided) {
      await eventually(() => expect(grp.dataset.decided).toBe("true"));
      for (const b of grp.querySelectorAll<HTMLButtonElement>("button")) expect(b.disabled).toBe(true);
      const yesBtn = within(grp).getByRole<HTMLButtonElement>("button", { name: "YES", hidden: true });
      const noBtn = within(grp).getByRole<HTMLButtonElement>("button", { name: "NO", hidden: true });
      expect(yesBtn.getAttribute("aria-pressed")).toBe(decided === "yes" ? "true" : "false");
      expect(noBtn.getAttribute("aria-pressed")).toBe(decided === "no" ? "true" : "false");
    } else {
      expect(grp.dataset.decided).not.toBe("true");
      for (const b of grp.querySelectorAll<HTMLButtonElement>("button")) expect(b.disabled).toBe(false);
    }
  }
  cov.invariant("decided_press");

  // 11. Raw HTML sanitization
  expect(surf.querySelector("script,[onerror]")).toBeNull();
  expect(surf.querySelector('img[src="x"]')).toBeNull();
  cov.invariant("no_raw_html");
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  });
}

abstract class Cmd implements fc.AsyncCommand<UiModel, Real> {
  abstract name: string;
  abstract check(m: Readonly<UiModel>): boolean;
  abstract apply(m: UiModel, r: Real): Promise<void>;
  async run(m: UiModel, r: Real) {
    const from = stateOf(m);
    await this.apply(m, r);
    await flush();
    cov.transition(from, this.name, stateOf(m));
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class Esc extends Cmd {
  name = "esc";
  check = () => true;
  async apply(m: UiModel) {
    const tip = !m.preview && !m.cmdk && !!document.querySelector('[role="tooltip"]');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    if (tip) {
      await eventually(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());
      return;
    }
    if (m.preview) m.preview = false;
    else if (m.cmdk) m.cmdk = false;
    else if (m.recording) m.recording = false;
    else if (m.form === "hidden") return;
    else {
      // hud.tsx:451 clears unseen threadFocus whenever focusBtn is not mounted (blocked).
      if (blocked(m) && m.threadFocus) m.threadFocus = false;
      if (m.reply) m.reply = null;
      else if (m.form === "full" && !blocked(m) && hasThread(m) && m.threadFocus) m.threadFocus = false;
      else if (hasThread(m)) {
        m.thread = null;
        m.threadDraft = null;
        m.draftThreadText = "";
        m.threadFocus = false;
      } else if (m.form === "full") {
        m.form = m.lastExpanded = "side";
      }
    }
  }
}

class ToggleVisibility extends Cmd {
  name = "toggle_visibility";
  check = (m: Readonly<UiModel>) => !m.cmdk && !m.preview;
  async apply(m: UiModel) {
    const useMeta = m.form === "side";
    const target = useMeta ? (primaryComposer() ?? document.body) : document.body;
    fireEvent.keyDown(target, { key: "b", code: "KeyB", metaKey: useMeta, ctrlKey: !useMeta });
    if (m.form !== "hidden") {
      m.form = "hidden";
      m.checkCursorEnd = false;
    } else {
      m.form = m.lastExpanded;
      m.checkCursorEnd = !blocked(m) && !hasThread(m);
    }
  }
}

class ToggleLayout extends Cmd {
  name = "toggle_layout";
  check = (m: Readonly<UiModel>) => !m.cmdk && !m.preview;
  async apply(m: UiModel) {
    const useMeta = m.form === "side";
    fireEvent.keyDown(document.body, { key: "B", code: "KeyB", metaKey: useMeta, ctrlKey: !useMeta, shiftKey: true });
    m.form = m.lastExpanded = m.form === "full" ? "side" : "full";
  }
}

class ToggleRail extends Cmd {
  name = "toggle_rail";
  check = (m: Readonly<UiModel>) => surface(m) && m.form === "full" && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const btn = screen.getByTestId("chat-list-toggle");
    await r.app.user.click(btn);
    m.railCollapsed = !m.railCollapsed;
  }
}

class Cmdk extends Cmd {
  name = "cmdk";
  check = (m: Readonly<UiModel>) => !m.preview;
  async apply(m: UiModel) {
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    m.cmdk = !m.cmdk;
  }
}

class PickChat extends Cmd {
  name = "pick_chat";
  constructor(readonly slot: 0 | 1 | 2) {
    super();
  }
  check = (m: Readonly<UiModel>) => m.cmdk && m.conn === "connected" && (m.profile === "p1" || this.slot < 2);
  async apply(m: UiModel, r: Real) {
    const ids = r.harness.ids;
    const chatId =
      m.profile === "p1"
        ? [ids.p1.adaChat, ids.p1.boChat, ids.p1.botToBotChat][this.slot]!
        : [ids.p2.adaChat, ids.p2.boChat][this.slot]!;
    const label = expectedChatLabel(r, m.profile, chatId);
    const opt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === label)!;
    await r.app.user.click(opt);
    m.cmdk = false;
    if (m.form === "hidden") m.form = m.lastExpanded;
    if (chatId !== m.chat) {
      m.recording = false;
      m.reply = null;
      m.checkCursorEnd = true;
    } else if (m.reply && m.reply.chat !== chatId) {
      m.reply = null;
    }
    m.chat = chatId;
    m.thread = null;
    m.threadDraft = null;
    m.draftThreadText = "";
    m.threadFocus = false;
  }
  toString = () => `pick_chat(${this.slot})`;
}

class OpenExistingThread extends Cmd {
  name = "open_thread";
  check = (m: Readonly<UiModel>) => surface(m) && m.profile === "p1" && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const tid = r.harness.ids.p1.adaThread;
    if (isChatArchived(r, "p1", tid)) return;
    await eventually(() => expect(primaryArticle("Ada topic root")).toBeTruthy());
    const art = primaryArticle("Ada topic root")!;
    const pill = [...art.querySelectorAll("button")].find((b) => b.textContent?.startsWith("↳"))!;
    await r.app.user.click(pill);
    m.thread = tid;
    m.threadDraft = null;
    m.draftThreadText = "";
    // Opening a thread puts focus in the thread composer (thread-draft.test.tsx rule).
    await eventually(() => expect(document.activeElement).toBe(threadComposer()));
  }
}

/**
 * Opens another bot's thread from the Full chat rail (catches #978!).
 * When `threadFocus` is true on bot 1's thread, clicking bot 2's thread MUST
 * keep `threadFocus` true while switching `chat` and `thread`.
 */
class OpenOtherBotThread extends Cmd {
  name = "open_other_bot_thread";
  check = (m: Readonly<UiModel>) =>
    surface(m) &&
    m.profile === "p1" &&
    m.form === "full" &&
    !m.cmdk &&
    !m.preview &&
    !m.recording;
  async apply(m: UiModel, r: Real) {
    const targetThread = m.chat === r.harness.ids.p1.adaChat ? r.harness.ids.p1.boThread : r.harness.ids.p1.adaThread;
    const targetParent = m.chat === r.harness.ids.p1.adaChat ? r.harness.ids.p1.boChat : r.harness.ids.p1.adaChat;
    if (isChatArchived(r, "p1", targetThread)) return;
    const hadOpen = hasThread(m);
    const keepFocus = hadOpen && m.threadFocus;
    cov.guard("thread_focus:keep_across_bots", keepFocus);
    await act(async () => r.harness.clickNotification({ kind: "chat", chatId: targetParent, threadId: targetThread }));
    if (targetParent !== m.chat) {
      m.recording = false;
      m.reply = null;
    } else if (m.reply && m.reply.chat !== targetThread) {
      m.reply = null;
    }
    m.chat = targetParent;
    m.thread = targetThread;
    m.threadDraft = null;
    m.draftThreadText = "";
    m.threadFocus = keepFocus;
  }
}

class OpenDraftThread extends Cmd {
  name = "open_draft_thread";
  constructor(readonly useEmpty: boolean) {
    super();
  }
  check = (m: Readonly<UiModel>) =>
    surface(m) && m.profile === "p1" && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const text = this.useEmpty ? "Empty thread root" : "Draftable root";
    const rootId = this.useEmpty ? r.harness.ids.p1.adaRootWithEmptyThread : r.harness.ids.p1.adaRootForDraft;
    await eventually(() => expect(primaryArticle(text)).toBeTruthy());
    const art = primaryArticle(text)!;
    const srvThread = r.harness.servers.p1.chats().find((c) => c.kind === "thread" && c.root_message_id === rootId);
    if (srvThread?.archived_at) return;
    const hasReplies = Boolean(srvThread && r.harness.servers.p1.messages(srvThread.id).length > 0);
    const existingPill = [...art.querySelectorAll("button")].find((b) => b.textContent?.startsWith("↳"));
    expect(Boolean(existingPill)).toBe(hasReplies);
    if (hasReplies) {
      // Already became a real thread in an earlier step of this sequence.
      await r.app.user.click(existingPill!);
      m.thread = srvThread!.id;
      m.threadDraft = null;
      m.draftThreadText = "";
      return;
    }
    const beforeCalls = r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/thread")).length;
    await r.app.user.click(within(art).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(threadPane()).toBeTruthy());
    // Opening a draft thread creates NOTHING on the server and focuses the thread input!
    expect(r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/thread")).length).toBe(beforeCalls);
    await eventually(() => expect(document.activeElement).toBe(threadComposer()));
    m.thread = null;
    m.threadDraft = rootId;
    m.draftThreadText = "";
  }
  toString = () => `open_draft_thread(${this.useEmpty ? "empty" : "fresh"})`;
}

class ToggleThreadFocus extends Cmd {
  name = "toggle_thread_focus";
  check = (m: Readonly<UiModel>) => surface(m) && m.form === "full" && hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const btn = await within(threadPane()!).findByTestId("thread-focus-btn");
    await r.app.user.click(btn);
    m.threadFocus = !m.threadFocus;
  }
}

class CloseThread extends Cmd {
  name = "close_thread";
  check = (m: Readonly<UiModel>) => surface(m) && hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    await r.app.user.click(within(threadPane()!).getByRole("button", { name: "Close thread" }));
    if (m.reply && m.reply.chat === m.thread) m.reply = null;
    m.thread = null;
    m.threadDraft = null;
    m.draftThreadText = "";
    m.threadFocus = false;
  }
}

/**
 * Types into the active writable composer using real keyboard input (no select-all-paste),
 * so if cursor placement after a draft restore is wrong (#924), the text order diverges!
 */
class Type extends Cmd {
  name = "type";
  constructor(readonly text: string) {
    super();
  }
  check = (m: Readonly<UiModel>) => surface(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const inThread = hasThread(m);
    if (inThread) {
      if (m.thread !== null && isChatArchived(r, m.profile, m.thread)) return;
      const el = threadComposer()!;
      el.focus();
      await r.app.user.keyboard(this.text);
      if (m.thread !== null) {
        const k = r.harness.draftKey(m.profile, m.thread);
        m.drafts.set(k, (m.drafts.get(k) ?? "") + this.text);
      } else {
        m.draftThreadText += this.text;
      }
      return;
    }
    if (isChatReadOnly(r, m.profile, m.chat)) return;
    const el = primaryComposer()!;
    const k = r.harness.draftKey(m.profile, m.chat);
    const prev = m.drafts.get(k) ?? "";
    if (m.checkCursorEnd && prev) {
      await expectCursorAtEnd(el, prev);
      m.checkCursorEnd = false;
    }
    if (document.activeElement !== el) {
      act(() => r.app.hud.getState().focusComposer(m.chat));
      await eventually(() => expect(document.activeElement).toBe(el));
    }
    await r.app.user.keyboard(this.text);
    m.drafts.set(k, prev + this.text);
  }
  toString = () => `type(${JSON.stringify(this.text)})`;
}

class Send extends Cmd {
  name = "send";
  check = (m: Readonly<UiModel>) => {
    if (!surface(m) || m.cmdk || m.preview || m.recording) return false;
    if (m.threadDraft !== null) return !!m.draftThreadText.trim();
    if (m.thread !== null) return !!(m.drafts.get(`${m.profile}\u0000owner\u0000${m.thread}`)?.trim());
    return !!(m.drafts.get(`${m.profile}\u0000owner\u0000${m.chat}`)?.trim());
  };
  async apply(m: UiModel, r: Real) {
    const srv = r.harness.servers[m.profile];
    if (m.threadDraft !== null) {
      const rootId = m.threadDraft;
      const text = m.draftThreadText;
      const el = threadComposer()!;
      const existingEmpty = srv.chats().find((c) => c.kind === "thread" && c.root_message_id === rootId);
      const beforeSends = r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length;
      fireEvent.keyDown(el, { key: "Enter" });
      await eventually(() => expect(r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length).toBe(beforeSends + 1));
      const thread = srv.chats().find((c) => c.kind === "thread" && c.root_message_id === rootId)!;
      if (existingEmpty) {
        expect(thread.id).toBe(existingEmpty.id);
        cov.guard("draft_thread:reuses_empty", true);
      } else {
        cov.guard("draft_thread:reuses_empty", false);
      }
      await eventually(() => expect(threadArticle(text)).toBeTruthy());
      m.thread = thread.id;
      m.threadDraft = null;
      m.draftThreadText = "";
      return;
    }
    const targetChat = m.thread ?? m.chat;
    if (isChatReadOnly(r, m.profile, targetChat) || isChatArchived(r, m.profile, targetChat)) return;
    const k = r.harness.draftKey(m.profile, targetChat);
    const text = m.drafts.get(k) ?? "";
    const el = m.thread !== null ? threadComposer()! : primaryComposer()!;
    const beforeSends = r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length;
    fireEvent.keyDown(el, { key: "Enter" });
    await eventually(() => expect(r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length).toBe(beforeSends + 1));
    const lastReq = r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).at(-1)!;
    const body = lastReq.body as { text?: string; reply_to?: number };
    if (m.reply && m.reply.chat === targetChat) {
      expect(body.reply_to).toBe(m.reply.messageId);
      m.reply = null;
    } else {
      expect(body.reply_to).toBeUndefined();
    }
    m.drafts.delete(k);
    await eventually(() => expect(m.thread !== null ? threadArticle(text) : primaryArticle(text)).toBeTruthy());
  }
}

/**
 * Fault: send fails with 503 -> composer keeps draft, reply chip, and threadDraft;
 * retry succeeds once.
 */
class SendFailRetry extends Cmd {
  name = "send_fail_retry";
  check = (m: Readonly<UiModel>) => {
    if (!surface(m) || m.cmdk || m.preview || m.recording) return false;
    if (m.threadDraft !== null) return !!m.draftThreadText.trim();
    if (m.thread !== null) return !!(m.drafts.get(`${m.profile}\u0000owner\u0000${m.thread}`)?.trim());
    return !!(m.drafts.get(`${m.profile}\u0000owner\u0000${m.chat}`)?.trim());
  };
  async apply(m: UiModel, r: Real) {
    const targetChat = m.thread ?? m.chat;
    if (m.threadDraft === null && (isChatReadOnly(r, m.profile, targetChat) || isChatArchived(r, m.profile, targetChat))) return;
    const el = hasThread(m) ? threadComposer()! : primaryComposer()!;
    const expectedText = m.threadDraft !== null ? m.draftThreadText : (m.drafts.get(r.harness.draftKey(m.profile, targetChat)) ?? "");
    r.harness.failNext(/^POST \/api\/chats\/\d+\/messages$/, 503, "server busy", 3);
    fireEvent.keyDown(el, { key: "Enter" });
    await eventually(() => expect(screen.getByText(/server busy/)).toBeTruthy());
    // Draft, reply chip, and threadDraft MUST stay intact on failure!
    expect(composerValue(el)).toBe(expectedText);
    if (m.reply && m.reply.chat === targetChat) expect(screen.getByTestId("reply-chip")).toBeTruthy();
    if (m.threadDraft !== null) expect(r.app.hud.getState().threadId).toBeNull();
    // Retry succeeds once.
    const before = r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length;
    fireEvent.keyDown(el, { key: "Enter" });
    await eventually(() => expect(r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length).toBe(before + 1));
    if (m.threadDraft !== null) {
      const thread = r.harness.servers[m.profile].chats().find((c) => c.kind === "thread" && c.root_message_id === m.threadDraft)!;
      m.thread = thread.id;
      m.threadDraft = null;
      m.draftThreadText = "";
    } else {
      m.drafts.delete(r.harness.draftKey(m.profile, targetChat));
      if (m.reply && m.reply.chat === targetChat) m.reply = null;
    }
  }
}

/**
 * Fault: send while WS is half-open/deaf -> message shows from HTTP reply once,
 * then replaying the WS frame still shows it once (replaces send-without-socket.test.tsx).
 */
class SendDeafSocket extends Cmd {
  name = "send_deaf_socket";
  check = (m: Readonly<UiModel>) => surface(m) && !hasThread(m) && !m.cmdk && !m.preview && !m.recording && m.chat !== 3;
  async apply(m: UiModel, r: Real) {
    if (isChatReadOnly(r, m.profile, m.chat)) return;
    const srv = r.harness.servers[m.profile];
    const el = primaryComposer()!;
    const k = r.harness.draftKey(m.profile, m.chat);
    const tag = `deaf-${r.harness.requests.length}`;
    el.focus();
    await r.app.user.keyboard(tag);
    srv.deaf = true;
    fireEvent.keyDown(el, { key: "Enter" });
    const countShown = () =>
      [...document.querySelectorAll('[data-pane="primary"] [data-message-id]')].filter((a) => a.textContent?.includes(tag)).length;
    await eventually(() => expect(countShown()).toBe(1));
    // Reconnect/replay WS frame: still shown once!
    srv.deaf = false;
    srv.replayBuffered();
    await settle();
    expect(countShown()).toBe(1);
    m.drafts.delete(k);
    if (m.reply && m.reply.chat === m.chat) m.reply = null;
  }
}

/**
 * Fault: hold an in-flight send, switch chat (or profile), then deliver the late reply.
 * The late reply must NOT leak into the new chat/profile or clear the new chat's draft!
 */
class SendLateSwitch extends Cmd {
  name = "send_late_switch";
  check = (m: Readonly<UiModel>) => surface(m) && !hasThread(m) && !m.cmdk && !m.preview && !m.recording && m.profile === "p1" && m.chat === 1;
  async apply(m: UiModel, r: Real) {
    const el = primaryComposer()!;
    const k1 = r.harness.draftKey("p1", m.chat);
    const tag = `late-${r.harness.requests.length}`;
    el.focus();
    await r.app.user.keyboard(tag);
    r.harness.holdNext(/^POST \/api\/chats\/\d+\/messages$/);
    fireEvent.keyDown(el, { key: "Enter" });
    await eventually(() => expect(r.harness.held.length).toBeGreaterThan(0));
    // Switch to bot 2's chat via ⌘K while send is in flight.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.queryByTestId("cmdk")).toBeTruthy());
    const opt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "bo")!;
    await r.app.user.click(opt);
    m.chat = r.harness.ids.p1.boChat;
    m.reply = null;
    m.checkCursorEnd = true;
    // Deliver late reply for chat 1 while viewing chat 2.
    const held = r.harness.held[0]!;
    await act(async () => held.release());
    await settle();
    // Chat 1's draft was cleared by its send, and chat 2 does NOT display chat 1's late message.
    m.drafts.delete(k1);
    expect(primaryArticle(tag)).toBeUndefined();
  }
}

class StartReply extends Cmd {
  name = "reply";
  check = (m: Readonly<UiModel>) =>
    surface(m) && !m.cmdk && !m.preview && !m.recording && m.reply === null && m.threadDraft === null && m.chat !== 3;
  async apply(m: UiModel, r: Real) {
    if (m.thread !== null) {
      if (isChatArchived(r, m.profile, m.thread)) return;
      const arts = [...threadPane()!.querySelectorAll<HTMLElement>("article")].filter((a) => within(a).queryByRole("button", { name: "Reply" }));
      if (arts.length === 0) return;
      const target = arts[0]!;
      await r.app.user.click(within(target).getByRole("button", { name: "Reply" }));
      m.reply = { chat: m.thread, messageId: Number(target.dataset.messageId) };
      await eventually(() => expect(document.activeElement).toBe(threadComposer()));
      return;
    }
    if (isChatReadOnly(r, m.profile, m.chat)) return;
    const arts = [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] article')].filter((a) => within(a).queryByRole("button", { name: "Reply" }));
    if (arts.length === 0) return;
    const target = arts[0]!;
    await r.app.user.click(within(target).getByRole("button", { name: "Reply" }));
    m.reply = { chat: m.chat, messageId: Number(target.dataset.messageId) };
    await eventually(() => expect(document.activeElement).toBe(primaryComposer()));
  }
}

class CancelReply extends Cmd {
  name = "cancel_reply";
  check = (m: Readonly<UiModel>) => surface(m) && m.reply !== null && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    await r.app.user.click(await screen.findByRole("button", { name: "Cancel reply" }));
    m.reply = null;
  }
}

class RenameThread extends Cmd {
  name = "rename_thread";
  constructor(readonly failFirst: boolean) {
    super();
  }
  check = (m: Readonly<UiModel>) =>
    surface(m) && m.profile === "p1" && m.form === "full" && !m.railCollapsed && m.thread !== null && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const tid = m.thread!;
    if (isChatArchived(r, "p1", tid)) return;
    const tp = threadPane()!;
    const editBtn = await within(tp).findByTestId("thread-title-edit");
    await r.app.user.click(editBtn);
    const input = await within(tp).findByTestId("thread-title-input");
    // Esc cancels without closing thread.
    fireEvent.change(input, { target: { value: "Discarded" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await eventually(() => expect(within(tp).queryByTestId("thread-title-input")).toBeNull());
    await settle();
    // Now rename for real (optionally failing first with 500 to check draft retention).
    await r.app.user.click(await within(tp).findByTestId("thread-title-edit"));
    const input2 = await within(tp).findByTestId("thread-title-input");
    const nextTitle = `Topic ${r.harness.requests.length}`;
    fireEvent.change(input2, { target: { value: nextTitle } });
    if (this.failFirst) {
      r.harness.failNext(/^PATCH \/api\/chats\/\d+$/, 500, "rename failed", 1);
      fireEvent.keyDown(input2, { key: "Enter" });
      await eventually(() => expect(within(tp).getByTestId("thread-header-error").textContent).toContain("rename failed"));
      expect((within(tp).getByTestId("thread-title-input") as HTMLInputElement).value).toBe(nextTitle);
    }
    fireEvent.keyDown(within(tp).getByTestId("thread-title-input"), { key: "Enter" });
    await eventually(() => expect(within(tp).queryByTestId("thread-title-input")).toBeNull());
    await eventually(() => expect(within(tp).getByTestId("thread-title-edit").textContent).toContain(nextTitle));
  }
  toString = () => `rename_thread(${this.failFirst ? "fail_then_ok" : "ok"})`;
}

class RenameSidebar extends Cmd {
  name = "rename_sidebar";
  check = (m: Readonly<UiModel>) =>
    surface(m) && m.profile === "p1" && m.form === "full" && !m.railCollapsed && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(_m: UiModel, r: Real) {
    const tid = r.harness.ids.p1.adaThread;
    if (isChatArchived(r, "p1", tid)) return;
    const rail = await screen.findByTestId("chat-rail");
    const renameBtn = await within(rail).findByTestId(`thread-rename-${tid}`);
    fireEvent.click(renameBtn);
    expect(r.app.hud.getState().threadId).toBeNull();
    const input = await within(rail).findByTestId(`thread-rename-input-${tid}`);
    // Empty/whitespace title shows validation error and stays open.
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await within(rail).findByTestId(`thread-error-${tid}`)).textContent).toMatch(/empty/i);
    // Esc cancels without navigating.
    fireEvent.change(input, { target: { value: "Cancel me" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await eventually(() => expect(within(rail).queryByTestId(`thread-rename-input-${tid}`)).toBeNull());
    expect(r.app.hud.getState().threadId).toBeNull();
    // Now save a trimmed new title.
    fireEvent.click(await within(rail).findByTestId(`thread-rename-${tid}`));
    const input2 = await within(rail).findByTestId(`thread-rename-input-${tid}`);
    const nextTitle = `Side ${r.harness.requests.length}`;
    fireEvent.change(input2, { target: { value: `  ${nextTitle}  ` } });
    fireEvent.keyDown(input2, { key: "Enter" });
    await eventually(() => expect(within(rail).queryByTestId(`thread-rename-input-${tid}`)).toBeNull());
    await eventually(() => expect(within(rail).getByText(nextTitle)).toBeTruthy());
  }
}

class ArchiveSidebar extends Cmd {
  name = "archive_sidebar";
  check = (m: Readonly<UiModel>) =>
    surface(m) && m.profile === "p1" && m.form === "full" && !m.railCollapsed && m.chat === 2 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(_m: UiModel, r: Real) {
    const tid = r.harness.ids.p1.boThread;
    if (isChatArchived(r, "p1", tid)) return;
    const rail = await screen.findByTestId("chat-rail");
    const btn = await within(rail).findByTestId(`thread-archive-${tid}`);
    fireEvent.click(btn);
    await eventually(() => expect(rail.querySelector(`button[data-thread-id="${tid}"]`)).toBeNull());
    expect(r.app.hud.getState().threadId).toBeNull();
  }
}

class ArchiveThread extends Cmd {
  name = "archive_thread";
  check = (m: Readonly<UiModel>) =>
    surface(m) && m.profile === "p1" && m.thread !== null && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    const tid = m.thread!;
    if (isChatArchived(r, "p1", tid)) {
      // Safe return path closes archived thread back to parent chat.
      await r.app.user.click(within(threadPane()!).getByTestId("archived-thread-back"));
      m.thread = null;
      m.threadFocus = false;
      return;
    }
    const tp = threadPane()!;
    const btn = await within(tp).findByTestId("thread-archive-btn");
    await r.app.user.click(btn);
    await eventually(() => expect(within(tp).getByTestId("thread-archived-badge")).toBeTruthy());
    if (m.reply && m.reply.chat === tid) m.reply = null;
  }
}

class PressButton extends Cmd {
  name = "press";
  constructor(readonly clicks: number) {
    super();
  }
  check = (m: Readonly<UiModel>) => surface(m) && m.profile === "p1" && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(_m: UiModel, r: Real) {
    await eventually(() => expect(primaryArticle("Hello from ada")).toBeTruthy());
    const art = primaryArticle("Hello from ada")!;
    const btn = within(art).getByRole<HTMLButtonElement>("button", { name: "YES" });
    const noBtn = within(art).getByRole<HTMLButtonElement>("button", { name: "NO" });
    const enabled = !r.harness.servers.p1.decidedPress(r.harness.ids.p1.adaChat, r.harness.ids.p1.adaRootWithButtons);
    expect(btn.disabled).toBe(!enabled);
    cov.guard("press:single_submit", enabled);
    const before = r.harness.requests.filter((q) => q.path.endsWith("/press")).length;
    if (enabled) r.harness.holdNext(/^POST \/api\/chats\/\d+\/messages\/\d+\/press$/);
    for (let i = 0; i < this.clicks; i++) fireEvent.click(btn);
    if (enabled) {
      await eventually(() => expect(btn.getAttribute("aria-busy")).toBe("true"));
      expect(noBtn.disabled).toBe(true);
      fireEvent.click(noBtn);
    }
    await settle();
    expect(r.harness.requests.filter((q) => q.path.endsWith("/press")).length).toBe(before + (enabled ? 1 : 0));
    if (enabled) {
      const held = r.harness.held.find((h) => h.path.endsWith("/press"))!;
      await act(async () => held.release());
      await eventually(() => expect(btn.disabled).toBe(true));
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      expect(noBtn.getAttribute("aria-pressed")).toBe("false");
    }
  }
  toString = () => `press(x${this.clicks})`;
}

class PressFail extends Cmd {
  name = "press_fail";
  check = (m: Readonly<UiModel>) => surface(m) && m.profile === "p1" && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(_m: UiModel, r: Real) {
    if (r.harness.servers.p1.decidedPress(r.harness.ids.p1.adaChat, r.harness.ids.p1.adaRootWithButtons)) return;
    await eventually(() => expect(primaryArticle("Hello from ada")).toBeTruthy());
    const grp = within(primaryArticle("Hello from ada")!).getByRole("group", { name: "Bot actions" });
    r.harness.failNext(/^POST \/api\/chats\/\d+\/messages\/\d+\/press$/, 500, "press boom", 3);
    await r.app.user.click(within(grp).getByRole("button", { name: "YES" }));
    await eventually(() => expect(within(grp).getByRole("alert").textContent).toContain("press boom"));
    expect(within(grp).getByRole<HTMLButtonElement>("button", { name: "YES" }).disabled).toBe(false);
  }
}

class PressLostRetry extends Cmd {
  name = "press_lost_retry";
  check = (m: Readonly<UiModel>) => surface(m) && m.profile === "p1" && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(_m: UiModel, r: Real) {
    if (r.harness.servers.p1.decidedPress(r.harness.ids.p1.adaChat, r.harness.ids.p1.adaRootWithButtons)) return;
    await eventually(() => expect(primaryArticle("Hello from ada")).toBeTruthy());
    const grp = within(primaryArticle("Hello from ada")!).getByRole("group", { name: "Bot actions" });
    // Network fails for all 3 automatic retries -> button unlocks and keeps its idempotency key for the next click.
    r.harness.loseNext(/^POST \/api\/chats\/\d+\/messages\/\d+\/press$/, 3);
    const before = r.harness.requests.filter((q) => q.path.endsWith("/press")).length;
    await r.app.user.click(within(grp).getByRole("button", { name: "YES" }));
    await eventually(() => expect(within(grp).getByRole("alert")).toBeTruthy());
    const afterFirst = r.harness.requests.filter((q) => q.path.endsWith("/press"));
    const k1 = (afterFirst.at(-1)?.body as { idempotency_key?: string })?.idempotency_key;
    expect(afterFirst.length).toBeGreaterThan(before);
    await r.app.user.click(within(grp).getByRole("button", { name: "NO" }));
    await eventually(() => expect(r.harness.requests.filter((q) => q.path.endsWith("/press")).length).toBeGreaterThan(afterFirst.length));
    const afterSecond = r.harness.requests.filter((q) => q.path.endsWith("/press"));
    const k2 = (afterSecond.at(-1)?.body as { idempotency_key?: string })?.idempotency_key;
    expect(k1).toBeTruthy();
    expect(k2).toBe(k1);
  }
}

class OpenPreview extends Cmd {
  name = "preview";
  check = (m: Readonly<UiModel>) => surface(m) && m.profile === "p1" && m.chat === 1 && !hasThread(m) && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    await eventually(() => expect(screen.getAllByRole("button", { name: "Open image shot.png" }).length).toBeGreaterThan(0));
    await r.app.user.click(screen.getAllByRole("button", { name: "Open image shot.png" })[0]!);
    m.preview = true;
  }
}

class CanvasLink extends Cmd {
  name = "canvas_link";
  constructor(readonly pane: boolean) {
    super();
  }
  check = (m: Readonly<UiModel>) => m.form !== "full" && m.conn === "connected" && !m.cmdk && !m.preview && !(this.pane && m.panes >= 4);
  async apply(m: UiModel) {
    const link = await screen.findByRole("link", { name: TASK_LINK });
    fireEvent.click(link, { ctrlKey: this.pane });
    if (this.pane) m.panes++;
    else m.preview = true;
  }
  toString = () => `canvas_link(${this.pane ? "ctrl" : "plain"})`;
}

function settleTarget(m: UiModel) {
  if (!m.target || m.conn !== "connected") return;
  m.target = m.cmdk = false;
  m.preview = true;
}

class Notification extends Cmd {
  name = "notification";
  check = () => true;
  async apply(m: UiModel, r: Real) {
    await act(async () => r.harness.clickNotification({ kind: "ref", ref: "task:412" }));
    m.target = true;
    settleTarget(m);
  }
}

class ChatNotification extends Cmd {
  name = "chat_notification";
  constructor(readonly slot: 0 | 1) {
    super();
  }
  check = () => true;
  async apply(m: UiModel, r: Real) {
    const chatId = m.profile === "p1" ? [r.harness.ids.p1.adaChat, r.harness.ids.p1.boChat][this.slot]! : [r.harness.ids.p2.adaChat, r.harness.ids.p2.boChat][this.slot]!;
    await act(async () => r.harness.clickNotification({ kind: "chat", chatId, threadId: null }));
    m.target = m.cmdk = m.preview = false;
    if (m.form === "hidden") m.form = m.lastExpanded;
    if (chatId !== m.chat) {
      m.recording = false;
      m.reply = null;
    } else if (m.reply && m.reply.chat !== chatId) {
      m.reply = null;
    }
    m.chat = chatId;
    m.thread = null;
    m.threadDraft = null;
    m.draftThreadText = "";
    m.threadFocus = false;
    m.checkCursorEnd = false;
  }
  toString = () => `chat_notification(${this.slot})`;
}

class Record extends Cmd {
  name = "record";
  check = (m: Readonly<UiModel>) => surface(m) && !hasThread(m) && !m.cmdk && !m.preview && !m.recording && m.chat !== 3;
  async apply(m: UiModel, r: Real) {
    if (isChatReadOnly(r, m.profile, m.chat)) return;
    fireEvent.keyDown(primaryComposer()!, { code: "Space", key: " ", altKey: true });
    m.recording = true;
  }
}

class StopVoice extends Cmd {
  name = "stop_voice";
  check = (m: Readonly<UiModel>) => surface(m) && m.recording && !m.cmdk && !m.preview;
  async apply(m: UiModel, r: Real) {
    const before = r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length;
    await eventually(() => expect(screen.getByRole("button", { name: "Stop and edit" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Stop and edit" }));
    m.recording = false;
    await settle();
    expect(r.harness.requests.filter((q) => q.method === "POST" && q.path.endsWith("/messages")).length).toBe(before);
    expect(screen.getByText(/^Too short to transcribe/)).toBeTruthy();
  }
}

class SwitchProfile extends Cmd {
  name = "switch_profile";
  check = (m: Readonly<UiModel>) => m.conn === "connected" && !m.cmdk && !m.preview && !m.recording;
  async apply(m: UiModel, r: Real) {
    // Save current profile's persisted companion UI state (threadDraft is never saved).
    m.savedProfileUi.set(m.profile, {
      form: m.form,
      lastExpanded: m.lastExpanded,
      railCollapsed: m.railCollapsed,
      chat: m.chat,
      thread: m.thread,
      threadFocus: m.thread !== null && m.threadFocus,
    });
    const next: ProfileId = m.profile === "p1" ? "p2" : "p1";
    await act(async () => r.harness.switchProfile(next));
    m.profile = next;
    const saved = m.savedProfileUi.get(next);
    if (saved) {
      m.form = saved.form;
      m.lastExpanded = saved.lastExpanded;
      m.railCollapsed = saved.railCollapsed;
      m.chat = saved.chat;
      m.thread = saved.thread;
      m.threadFocus = saved.threadFocus;
    } else {
      m.chat = next === "p1" ? r.harness.ids.p1.adaChat : r.harness.ids.p2.adaChat;
      m.thread = null;
      m.threadFocus = false;
    }
    m.threadDraft = null;
    m.draftThreadText = "";
    m.reply = null;
    m.checkCursorEnd = false;
    await eventually(() => expect(r.harness.connState.status).toBe("connected"));
  }
}

class Restart extends Cmd {
  name = "restart";
  check = (m: Readonly<UiModel>) => m.conn === "connected";
  async apply(m: UiModel, r: Real) {
    r.app.unmount();
    r.harness.hub.reset();
    r.harness.hub.setConnected(true);
    r.app = mountRealApp(r.harness);
    m.threadDraft = null;
    m.draftThreadText = "";
    if (m.thread !== null && isChatArchived(r, m.profile, m.thread)) m.thread = null;
    if (m.thread === null) m.threadFocus = false;
    m.cmdk = false;
    m.preview = false;
    m.recording = false;
    m.reply = null;
    m.checkCursorEnd = false;
  }
}

class SetConn extends Cmd {
  name = "conn";
  constructor(readonly status: "offline" | "unauthorized" | "client_too_old" | "server_too_old" | "reconnecting" | "connected") {
    super();
  }
  check = (m: Readonly<UiModel>) => !m.cmdk && !m.preview && !m.recording && m.conn !== this.status;
  async apply(m: UiModel, r: Real) {
    const prev = m.conn;
    if (this.status === "connected") {
      await act(async () => r.harness.setServerMode("ok"));
      await eventually(() => expect(r.harness.connState.status).toBe("connected"));
      m.conn = "connected";
      settleTarget(m);
      if (prev !== "connected") cov.fault(prev, true);
      return;
    }
    if (this.status === "reconnecting") {
      if (prev !== "connected") return;
      await act(async () => r.harness.triggerReconnect());
      m.conn = "reconnecting";
      cov.fault("reconnecting", false);
      await eventually(() => expect(["reconnecting", "connected"]).toContain(r.harness.connState.status));
      await act(async () => void r.harness.bridge.retry());
      await eventually(() => expect(r.harness.connState.status).toBe("connected"));
      m.conn = "connected";
      cov.fault("reconnecting", true);
      return;
    }
    const next = this.status;
    await act(async () => r.harness.setServerMode(next));
    m.conn = next;
    // Unmounting ChatSurface while blocked drops unsent (unpersisted) draft-thread text.
    if (blocked(m)) m.draftThreadText = "";
    cov.fault(next, false);
    await eventually(() => expect(r.harness.connState.status).toBe(next));
  }
  toString = () => `conn(${this.status})`;
}

class RawHtml extends Cmd {
  name = "html";
  check = (m: Readonly<UiModel>) => m.conn === "connected" && m.profile === "p1";
  async apply(_m: UiModel, r: Real) {
    await act(async () => void r.harness.servers.p1.says("bot:ada", r.harness.ids.p1.adaChat, HTML));
  }
}

/** Returns all currently enabled actions for state `m` (zero wasted/skipped steps). */
function validActions(m: UiModel): Cmd[] {
  const out: Cmd[] = [];
  const push = (c: Cmd, weight = 1) => {
    if (!c.check(m)) return;
    for (let i = 0; i < weight; i++) out.push(c);
  };

  push(new Esc(), hasThread(m) || m.reply || m.cmdk || m.preview || m.recording ? 2 : 1);
  push(new ToggleVisibility(), m.form === "hidden" ? 4 : m.form === "full" || m.drafts.size > 0 ? 3 : 1);
  push(new ToggleLayout(), m.form === "side" ? 2 : 1);
  push(new ToggleRail(), 1);
  push(new Cmdk(), m.cmdk ? 1 : m.form === "hidden" || m.drafts.size > 0 ? 3 : 2);
  for (const slot of [0, 1, 2] as const) push(new PickChat(slot), m.drafts.size > 0 ? 4 : 3);
  push(new OpenExistingThread(), m.form === "full" ? 6 : 2);
  push(new OpenOtherBotThread(), m.threadFocus ? 12 : 2);
  push(new OpenDraftThread(false), 5);
  push(new OpenDraftThread(true), 5);
  push(new ToggleThreadFocus(), m.threadFocus ? 1 : 10);
  push(new CloseThread(), m.reply && m.reply.chat === m.thread ? 8 : 1);
  push(new Type("ab"), m.threadDraft !== null ? 12 : m.reply !== null ? 6 : m.drafts.size === 0 ? 4 : 2);
  push(new Type("cd"), m.drafts.size > 0 ? 3 : 1);
  push(new Send(), m.threadDraft !== null ? 14 : m.reply !== null ? 8 : 2);
  push(new SendFailRetry(), 2);
  push(new SendDeafSocket(), 2);
  push(new SendLateSwitch(), m.drafts.size > 0 ? 3 : 1);
  push(new StartReply(), 3);
  push(new CancelReply(), 2);
  push(new RenameThread(false), 1);
  push(new RenameThread(true), 2);
  push(new RenameSidebar(), 2);
  push(new ArchiveThread(), 2);
  push(new ArchiveSidebar(), 2);
  push(new PressButton(2), 3);
  push(new PressButton(3), 3);
  push(new PressFail(), 1);
  push(new PressLostRetry(), 1);
  push(new OpenPreview(), 1);
  push(new CanvasLink(false), 1);
  push(new CanvasLink(true), 1);
  push(new Notification(), blocked(m) ? 4 : 1);
  push(new ChatNotification(0), m.threadFocus ? 4 : 1);
  push(new ChatNotification(1), m.threadFocus ? 4 : 1);
  push(new Record(), 2);
  push(new StopVoice(), 4);
  push(new SwitchProfile(), 1);
  push(new Restart(), m.drafts.size > 0 ? 4 : 1);
  if (m.conn !== "connected") {
    push(new SetConn("connected"), 5);
  } else {
    for (const s of ["offline", "unauthorized", "client_too_old", "server_too_old", "reconnecting"] as const) {
      push(new SetConn(s), 1);
    }
  }
  push(new RawHtml(), 1);
  return out;
}

describe("Desktop chat screen UI model (MBT on shared models)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it(
    "matches the UI model over generated sequences on the real client stack",
    async () => {
      await runMbt(
        fc.asyncProperty(
          fc.noShrink(fc.boolean()),
          fc.array(fc.noShrink(fc.integer({ min: 0, max: 999 })), { minLength: 10, maxLength: 16 }),
          async (startFull, picks) => {
            cov.sequence();
            const harness = new DesktopChatHarness();
            if (startFull) {
              harness.uiStates.set("p1", {
                version: 1,
                companion: { form: "full", lastExpanded: "full", chatId: harness.ids.p1.adaChat, threadId: null, railCollapsed: false },
              });
            }
            const app = mountRealApp(harness);
            const real: Real = { harness, app };
            await eventually(() => expect(harness.connState.status).toBe("connected"));
            const initForm: Form = startFull ? "full" : "side";
            const model: UiModel = {
              profile: "p1",
              form: initForm,
              lastExpanded: initForm,
              railCollapsed: false,
              chat: harness.ids.p1.adaChat,
            thread: null,
            threadDraft: null,
            threadFocus: false,
            reply: null,
            cmdk: false,
            preview: false,
            recording: false,
            conn: "connected",
            target: false,
            panes: 1,
            drafts: new Map(),
            savedProfileUi: new Map(),
            draftThreadText: "",
            checkCursorEnd: false,
          };
          const trace: string[] = [];
          try {
            await settle();
            await check(model, real);
            for (const p of picks) {
              const pool = validActions(model);
              if (pool.length === 0) break;
              const cmd = pool[p % pool.length]!;
              trace.push(cmd.toString());
              await cmd.run(model, real);
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            throw new Error(`Sequence [${trace.join(" -> ")}]:\n${msg}`, { cause: e });
          } finally {
            real.app.unmount();
            harness.dispose();
          }
        }),
        config,
        COMMAND,
      );
      cov.write(config, COMMAND);
      console.log(cov.markdown(config, COMMAND));
      if (config.pinned) {
        const missing = cov.missing();
        expect(missing.states).toEqual([]);
        expect(missing.invariants).toEqual([]);
        expect(missing.guards).toEqual([]);
        expect(missing.faults).toEqual([]);
      }
    },
    Math.max(180_000, config.cases * 4000),
  );
});
