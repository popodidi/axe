// @vitest-environment jsdom
/**
 * Unit & integration tests for inline `@` primitive mentions, caret-anchored
 * list-only picker placement, canonical-only DraftStore v2, untrusted clipboard
 * validation, and older-server 404 fallback.
 */
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_MIME, sanitizeCanonicalDraft } from "../shared/draft";
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp } from "../test/render";
import { computePickerPlacement } from "./components/mention-picker";

const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const sends = (api: MockApi) =>
  api.calls
    .filter((c) => c.method === "sendMessage")
    .map((c) => c.args[0] as { text: string; refs?: string[] });

describe("inline primitive mentions", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("opens list-only picker on @, ignores emails and @<space>, narrows with @kind:, inserts atomic pill without sending, and sends canonical text + refs", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // 1. Plain email never opens picker
    await app.user.click(composer());
    await app.user.type(composer(), "alice@example.com ");
    expect(document.querySelector('[data-mention-picker="true"]')).toBeNull();

    // 2. Literal `@ ` (space) dismisses picker
    await app.user.type(composer(), "@ ");
    expect(document.querySelector('[data-mention-picker="true"]')).toBeNull();

    // 3. Typing `@文件` opens caret-anchored list-only picker (zero tabs/toolbars)
    await app.user.type(composer(), "@文件");
    await eventually(() => {
      const picker = document.querySelector('[data-mention-picker="true"]');
      expect(picker).toBeTruthy();
      expect(picker?.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
    });
    const picker = document.querySelector('[data-mention-picker="true"]')!;
    expect(picker.querySelector('[role="tablist"]')).toBeNull();
    expect(picker.querySelector('[role="toolbar"]')).toBeNull();

    // 4. Escape dismisses picker without bubbling to HUD, leaving raw text intact
    fireEvent.keyDown(composer(), { key: "Escape" });
    await eventually(() => expect(document.querySelector('[data-mention-picker="true"]')).toBeNull());
    expect(composerValue(composer())).toContain("@文件");

    // 5. Inline `@task:ploy` narrows to tasks only, Enter selects pill without sending
    await app.user.type(composer(), " @task:ploy");
    await eventually(() => {
      const opts = document.querySelectorAll('[data-mention-picker="true"] [role="option"]');
      expect(opts.length).toBe(1);
      expect(opts[0]?.getAttribute("data-mention-option")).toBe("task:412");
    });

    await app.user.keyboard("{Enter}");
    await eventually(() => expect(document.querySelector('[data-mention-picker="true"]')).toBeNull());
    expect(sends(api)).toHaveLength(0);
    expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy();

    // 6. Plain Enter with picker closed sends canonical `task:412` + `refs: ["task:412"]`
    await app.user.keyboard("{Enter}");
    await eventually(() => expect(sends(api)).toHaveLength(1));
    expect(sends(api)[0].text).toContain("task:412");
    expect(sends(api)[0].refs).toEqual(["task:412"]);
  });

  it("degrades gracefully with quiet notice on older server returning 404", async () => {
    const api = new MockApi();
    api.searchUnsupported = true;
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    await app.user.click(composer());
    await app.user.type(composer(), "@deploy");
    await eventually(() => {
      expect(screen.getByText("Inline search requires a newer Axe server")).toBeTruthy();
    });
  });

  it("validates untrusted rich clipboard tokens and drops spoofed or invalid mentions", () => {
    const valid = sanitizeCanonicalDraft({
      text: "Check task:412 and bot:cos",
      mentions: [
        { offset: 6, length: 8, kind: "task", id: "412", title: "SHOULD_BE_STRIPPED" },
        { offset: 19, length: 7, kind: "bot", id: "cos" },
        // Spoofed offset mismatch (text does not match token)
        { offset: 0, length: 5, kind: "task", id: "999" },
        // Path traversal doc id
        { offset: 0, length: 10, kind: "doc", id: "../secret" },
        // Invalid kind
        { offset: 0, length: 6, kind: "admin", id: "1" },
      ],
    });
    expect(valid).toEqual({
      text: "Check task:412 and bot:cos",
      mentions: [
        { offset: 6, length: 8, kind: "task", id: "412" },
        { offset: 19, length: 7, kind: "bot", id: "cos" },
      ],
    });
    expect(CLIPBOARD_MIME).toBe("application/x-axe-composer+json");
  });

  it("computePickerPlacement flips above/below and clamps inside visible pane and viewport bounds", () => {
    const viewport = { left: 0, top: 0, right: 800, bottom: 600 };
    const narrowPane = { left: 460, top: 40, right: 780, bottom: 580 }; // 320px wide pane

    // Near bottom-right: prefers above, shifts inward so right edge stays <= 780 - 8
    const br = computePickerPlacement({ left: 740, right: 742, top: 520, bottom: 540 }, viewport, narrowPane, 200);
    expect(br.side).toBe("above");
    expect(br.left).toBeGreaterThanOrEqual(narrowPane.left + 8);
    expect(br.left + br.width).toBeLessThanOrEqual(narrowPane.right - 8);
    expect(br.top).toBeGreaterThanOrEqual(narrowPane.top + 8);

    // Near top edge: flips below caret
    const top = computePickerPlacement({ left: 500, right: 502, top: 60, bottom: 80 }, viewport, narrowPane, 200);
    expect(top.side).toBe("below");
    expect(top.top).toBeGreaterThanOrEqual(86);
    expect(top.top + top.maxHeight).toBeLessThanOrEqual(narrowPane.bottom - 8);
  });
});

const BLOB_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";

function pasteMentions(
  target: HTMLElement,
  text: string,
  mentions: Array<{ offset: number; length: number; kind: "task" | "doc" | "blob" | "bot"; id: string }>,
) {
  const payload = JSON.stringify({ text, mentions });
  const dt = {
    files: [] as File[],
    getData: (type: string) => {
      if (type === "text/plain") return text;
      if (type === CLIPBOARD_MIME) return payload;
      return "";
    },
  };
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: dt });
  target.dispatchEvent(ev);
}

describe("clickable composer mention pills", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("opens task, doc, blob in canvas and bot in Portal on click without sending, deleting pills, or losing draft", async () => {
    const api = new MockApi();
    api.refs.set("task:412", {
      ref: "task:412",
      kind: "task",
      id: "412",
      found: true,
      title: "Deploy release",
      state: "in_progress",
    });
    api.refs.set("doc:design/spec.md", {
      ref: "doc:design/spec.md",
      kind: "doc",
      id: "design/spec.md",
      found: true,
      title: "Design Spec",
    });
    api.refs.set(`blob:${BLOB_SHA}`, {
      ref: `blob:${BLOB_SHA}`,
      kind: "blob",
      id: BLOB_SHA,
      found: true,
      name: "report.png",
      content_type: "image/png",
      size: 2048,
    });
    api.refs.set("bot:cos", {
      ref: "bot:cos",
      kind: "bot",
      id: "cos",
      found: true,
      name: "cos",
      title: "cos",
    });

    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // Start in full-area chat so we also verify clicking reveals the canvas (full -> side) while keeping the draft.
    app.hud.getState().setForm("full");
    await eventually(() => expect(app.hud.getState().form).toBe("full"));

    const taskTok = "task:412";
    const docTok = "doc:design/spec.md";
    const blobTok = `blob:${BLOB_SHA}`;
    const botTok = "bot:cos";
    const text = `Review ${taskTok} ${docTok} ${blobTok} with ${botTok} soon`;
    const mentions = [
      { offset: text.indexOf(taskTok), length: taskTok.length, kind: "task" as const, id: "412" },
      { offset: text.indexOf(docTok), length: docTok.length, kind: "doc" as const, id: "design/spec.md" },
      { offset: text.indexOf(blobTok), length: blobTok.length, kind: "blob" as const, id: BLOB_SHA },
      { offset: text.indexOf(botTok), length: botTok.length, kind: "bot" as const, id: "cos" },
    ];

    await app.user.click(composer());
    pasteMentions(composer(), text, mentions);

    await eventually(() => {
      expect(composer().querySelectorAll("[data-mention-ref]").length).toBe(4);
      expect(composer().querySelector('[data-mention-ref="task:412"]')?.getAttribute("data-resolved")).toBe("true");
    });

    const taskPill = composer().querySelector<HTMLElement>('[data-mention-ref="task:412"]')!;
    const docPill = composer().querySelector<HTMLElement>('[data-mention-ref="doc:design/spec.md"]')!;
    const blobPill = composer().querySelector<HTMLElement>(`[data-mention-ref="blob:${BLOB_SHA}"]`)!;
    const botPill = composer().querySelector<HTMLElement>('[data-mention-ref="bot:cos"]')!;

    expect(taskPill.getAttribute("role")).toBe("button");
    expect(taskPill.getAttribute("tabindex")).toBe("0");
    expect(taskPill.getAttribute("aria-label")).toContain("Deploy release");

    // 1. Click task pill -> opens Preview Modal, preserves full form and draft, zero sends.
    await app.user.click(taskPill);
    await eventually(() => expect(screen.getByTestId("preview-modal")).toBeTruthy());
    expect(app.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 });
    expect(app.hud.getState().form).toBe("full");
    expect(document.querySelector('[data-component-id]')).toBeNull();
    expect(sends(api)).toHaveLength(0);
    expect(composer().querySelectorAll("[data-mention-ref]").length).toBe(4);
    expect(composerValue(composer())).toContain("Review");
    expect(composerValue(composer())).toContain("soon");

    // 2. Click doc pill -> replaces active preview with doc Preview Modal.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await app.user.click(docPill);
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "doc", path: "design/spec.md" }));

    // 3. Click blob pill -> opens blob Preview Modal.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await app.user.click(blobPill);
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "blob", sha256: BLOB_SHA }));

    // 4. Click bot pill -> pairs & navigates chat surface without opening a canvas pane; Cmd+click opens axe.chat pane.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await app.user.click(botPill);
    await eventually(() => expect(api.calls.some((c) => c.method === "pairChat" && c.args[0] === "cos")).toBe(true));
    expect(document.querySelector('[data-component-id]')).toBeNull();
    fireEvent.click(botPill, { metaKey: true });
    await eventually(() => expect(document.querySelector('[data-component-id="axe.chat"]')).toBeTruthy());
    expect(api.calls.filter((c) => c.method === "openPortal")).toHaveLength(0);

    // Draft and all 4 pills remain intact; nothing was submitted or duplicated.
    expect(sends(api)).toHaveLength(0);
    expect(composer().querySelectorAll("[data-mention-ref]").length).toBe(4);
    expect(composerValue(composer()).match(/Review/g)).toHaveLength(1);
  });

  it("supports intentional keyboard activation on focused pill without interfering with editing keys or submission", async () => {
    const api = new MockApi();
    api.refs.set("task:412", {
      ref: "task:412",
      kind: "task",
      id: "412",
      found: true,
      title: "Deploy release",
      state: "in_progress",
    });
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    const text = "Check task:412 ";
    await app.user.click(composer());
    pasteMentions(composer(), text, [{ offset: 6, length: 8, kind: "task", id: "412" }]);
    await eventually(() => expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy());

    const pill = composer().querySelector<HTMLElement>('[data-mention-ref="task:412"]')!;

    // Caret arrow keys in editor never accidentally open the pill.
    fireEvent.keyDown(composer(), { key: "ArrowLeft" });
    fireEvent.keyDown(composer(), { key: "ArrowRight" });
    expect(document.querySelector('[data-component-id="axe.task"]')).toBeNull();

    // Focusing the pill and pressing Backspace/Delete never navigates or submits.
    pill.focus();
    expect(document.activeElement).toBe(pill);
    fireEvent.keyDown(pill, { key: "Backspace" });
    fireEvent.keyDown(pill, { key: "Delete" });
    expect(document.querySelector('[data-component-id="axe.task"]')).toBeNull();
    expect(sends(api)).toHaveLength(0);
    expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy();

    // Pressing Enter on the focused pill opens the task in Preview Modal WITHOUT submitting the message.
    fireEvent.keyDown(pill, { key: "Enter" });
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
    expect(sends(api)).toHaveLength(0);
    expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(app.hud.getState().preview).toBeNull());

    // Pressing Escape on the focused pill returns focus to the editor.
    pill.focus();
    fireEvent.keyDown(pill, { key: "Escape" });
    expect(document.activeElement).toBe(composer());

    // Pressing Space on a focused bot pill pairs the bot chat without inserting a space or sending.
    api.refs.set("bot:cos", { ref: "bot:cos", kind: "bot", id: "cos", found: true, name: "cos", title: "cos" });
    pasteMentions(composer(), "bot:cos", [{ offset: 0, length: 7, kind: "bot", id: "cos" }]);
    await eventually(() => expect(composer().querySelector('[data-mention-ref="bot:cos"]')).toBeTruthy());
    const botPill = composer().querySelector<HTMLElement>('[data-mention-ref="bot:cos"]')!;
    botPill.focus();
    fireEvent.keyDown(botPill, { key: " " });
    await eventually(() => expect(api.calls.some((c) => c.method === "pairChat" && c.args[0] === "cos")).toBe(true));
    expect(sends(api)).toHaveLength(0);
  });

  it("handles stale, deleted, or permission-denied refs gracefully without leaking content or navigating", async () => {
    const api = new MockApi();
    api.refs.set("task:9999", { ref: "task:9999", kind: "task", id: "9999", found: false });
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    await app.user.click(composer());
    pasteMentions(composer(), "Missing task:9999 ref", [{ offset: 8, length: 9, kind: "task", id: "9999" }]);

    await eventually(() => {
      const pill = composer().querySelector('[data-mention-ref="task:9999"]');
      expect(pill?.getAttribute("data-unavailable")).toBe("true");
      expect(pill?.getAttribute("aria-disabled")).toBe("true");
    });

    const pill = composer().querySelector<HTMLElement>('[data-mention-ref="task:9999"]')!;
    expect(pill.textContent).toBe("task:9999");

    await app.user.click(pill);
    pill.focus();
    fireEvent.keyDown(pill, { key: "Enter" });
    fireEvent.keyDown(pill, { key: " " });

    expect(document.querySelector('[data-component-id="axe.task"]')).toBeNull();
    expect(api.calls.filter((c) => c.method === "openPortal")).toHaveLength(0);
    expect(sends(api)).toHaveLength(0);
    expect(composer().querySelector('[data-mention-ref="task:9999"]')).toBeTruthy();
  });

  it("preserves unsent draft with mention pills across chat switch and thread composer clicks", async () => {
    const api = new MockApi();
    api.refs.set("task:412", {
      ref: "task:412",
      kind: "task",
      id: "412",
      found: true,
      title: "Deploy release",
      state: "in_progress",
    });
    api.refs.set("doc:design/spec.md", {
      ref: "doc:design/spec.md",
      kind: "doc",
      id: "design/spec.md",
      found: true,
      title: "Design Spec",
    });
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // Paste mention in main chat composer
    await app.user.click(composer());
    pasteMentions(composer(), "See task:412 please", [{ offset: 4, length: 8, kind: "task", id: "412" }]);
    await eventually(() => expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy());

    // Switch to chat 2 and back to chat 1 -> draft and pill restored and still clickable
    app.hud.getState().setChat(2);
    await eventually(() => expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeNull());
    app.hud.getState().setChat(1);
    await eventually(() => expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy());
    await app.user.click(composer().querySelector<HTMLElement>('[data-mention-ref="task:412"]')!);
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(app.hud.getState().preview).toBeNull());

    // Open thread composer, paste doc pill, click it -> opens doc Preview Modal and preserves thread draft
    const firstMsg = document.querySelector<HTMLElement>('[role="log"] article')!;
    await app.user.hover(firstMsg);
    const threadBtn = firstMsg.querySelector<HTMLButtonElement>('button[aria-label="Reply in thread"]');
    expect(threadBtn).toBeTruthy();
    await app.user.click(threadBtn!);
    const threadComposer = () => document.querySelector<HTMLElement>('[data-pane="thread"] [data-composer="thread"]')!;
    await eventually(() => expect(threadComposer()).toBeTruthy());

    await app.user.click(threadComposer());
    pasteMentions(threadComposer(), "Thread doc:design/spec.md note", [
      { offset: 7, length: 18, kind: "doc", id: "design/spec.md" },
    ]);
    await eventually(() => expect(threadComposer().querySelector('[data-mention-ref="doc:design/spec.md"]')).toBeTruthy());

    await app.user.click(threadComposer().querySelector<HTMLElement>('[data-mention-ref="doc:design/spec.md"]')!);
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "doc", path: "design/spec.md" }));
    expect(sends(api)).toHaveLength(0);
    expect(threadComposer().querySelector('[data-mention-ref="doc:design/spec.md"]')).toBeTruthy();
    expect(composerValue(threadComposer())).toContain("Thread");
  });

  it("keeps image attachment preview intact alongside clickable mention pills", async () => {
    const savedCreate = URL.createObjectURL;
    const savedRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:shot-preview");
    URL.revokeObjectURL = vi.fn();
    try {
      const api = new MockApi();
      api.refs.set("task:412", {
        ref: "task:412",
        kind: "task",
        id: "412",
        found: true,
        title: "Deploy release",
        state: "in_progress",
      });
      const app = mountApp(api);
      await eventually(() => expect(composer()).toBeTruthy());

      // Attach an image file to the composer
      const fileInput = document.querySelector<HTMLInputElement>('[data-pane="primary"] input[type="file"]')!;
      const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
      await app.user.upload(fileInput, png);
      await eventually(() => expect(screen.getByRole("button", { name: "Preview shot.png" })).toBeTruthy());

      // Add a mention pill in the same unsent draft and click it
      await app.user.click(composer());
      pasteMentions(composer(), "See task:412 with shot", [{ offset: 4, length: 8, kind: "task", id: "412" }]);
      await eventually(() => expect(composer().querySelector('[data-mention-ref="task:412"]')).toBeTruthy());

      await app.user.click(composer().querySelector<HTMLElement>('[data-mention-ref="task:412"]')!);
      await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
      fireEvent.keyDown(document.body, { key: "Escape" });
      await eventually(() => expect(app.hud.getState().preview).toBeNull());

      // Attachment is still present and clicking it opens the shared Preview Modal for the blob
      await eventually(() => expect(document.querySelector('[data-pane="primary"] [aria-label="Attachments"] li')?.getAttribute("data-status")).toBe("ready"));
      const previewBtn = screen.getByRole("button", { name: "Preview shot.png" });
      await app.user.click(previewBtn);
      await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "shot.png" }));
      expect(screen.getByTestId("preview-modal")).toBeTruthy();
      expect(sends(api)).toHaveLength(0);
    } finally {
      URL.createObjectURL = savedCreate;
      URL.revokeObjectURL = savedRevoke;
    }
  });
});
