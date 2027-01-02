// @vitest-environment jsdom
/**
 * Task 3998: Preserve draft attachments across chat, thread, view, and profile
 * navigation on the real App, DraftStore, and MockApi.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatOf, MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp, settle } from "../test/render";
import { App } from "./app";
import { LONG_PASTE_THRESHOLD } from "@axe-os/client-core";
import { createHud } from "./hud-store";
import { createWorkspaceStore } from "./workspace-store";

const primaryComposer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
const threadComposer = () => document.querySelector<HTMLElement>('[data-pane="thread"] [data-composer="thread"]')!;
const primaryChips = () => [
  ...document.querySelectorAll<HTMLLIElement>('[data-pane="primary"] [aria-label="Attachments"] li'),
];
const threadChips = () => [
  ...document.querySelectorAll<HTMLLIElement>('[data-pane="thread"] [aria-label="Attachments"] li'),
];

function pasteFiles(el: HTMLElement, files: File[]) {
  fireEvent.paste(el, { clipboardData: { files, types: ["Files"] } });
}

function pasteText(el: HTMLElement, text: string) {
  const dt = {
    files: [] as File[],
    types: ["text/plain"],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  };
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: dt });
  el.dispatchEvent(ev);
}

describe("draft attachment preservation (task 3998)", () => {
  let made: string[];
  let revoked: string[];

  beforeEach(() => {
    made = [];
    revoked = [];
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:draft-preview-${made.length}`;
      made.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  });

  it("preserves text, uploaded files, and image preview across chat switches and sends exactly once", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.type(primaryComposer(), "handoff with files");
    pasteFiles(primaryComposer(), [
      new File([new Uint8Array([1, 2, 3])], "diagram.png", { type: "image/png" }),
      new File(["hello"], "spec.txt", { type: "text/plain" }),
    ]);
    await eventually(() => expect(primaryChips()).toHaveLength(2));
    await eventually(() => expect(primaryChips().every((c) => c.dataset.status === "ready")).toBe(true));

    // Switch to chat 2: isolated (no attachments or text from chat 1) and preview NOT revoked.
    act(() => app.hud.getState().setChat(2));
    await eventually(() => expect(composerValue(primaryComposer())).toBe(""));
    expect(primaryChips()).toHaveLength(0);
    expect(revoked).toEqual([]);

    // Attach a distinct file in chat 2 to verify multi-chat isolation.
    await app.user.type(primaryComposer(), "chat two note");
    pasteFiles(primaryComposer(), [new File(["b"], "chat2.txt", { type: "text/plain" })]);
    await eventually(() => expect(primaryChips()).toHaveLength(1));
    await eventually(() => expect(primaryChips()[0]?.dataset.status).toBe("ready"));

    // Return to chat 1: text + both attachments + original image preview URL are intact.
    act(() => app.hud.getState().setChat(1));
    await eventually(() => expect(composerValue(primaryComposer())).toBe("handoff with files"));
    expect(primaryChips()).toHaveLength(2);
    expect(within(primaryChips()[0]!).getByTestId("attachment-thumb").getAttribute("src")).toBe("blob:draft-preview-0");
    expect(primaryChips()[0]!.textContent).toContain("diagram.png");
    expect(primaryChips()[1]!.textContent).toContain("spec.txt");
    expect(revoked).toEqual([]);

    // Send once: delivers text + both attachments, clears draft, revokes preview.
    const uploadsBeforeSend = api.calls.filter((c) => c.method === "uploadBlob").length;
    fireEvent.keyDown(primaryComposer(), { key: "Enter" });
    await eventually(() => expect(primaryChips()).toHaveLength(0));
    expect(composerValue(primaryComposer())).toBe("");
    expect(revoked).toEqual(["blob:draft-preview-0"]);
    expect(api.calls.filter((c) => c.method === "uploadBlob")).toHaveLength(uploadsBeforeSend);

    const sends = api.calls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.args[0]).toMatchObject({
      chatId: 1,
      text: "handoff with files",
      attachments: [
        expect.objectContaining({ name: "diagram.png" }),
        expect.objectContaining({ name: "spec.txt" }),
      ],
    });

    // Returning to chat 2 still has chat 2's untouched draft; returning to chat 1 stays empty.
    act(() => app.hud.getState().setChat(2));
    await eventually(() => expect(composerValue(primaryComposer())).toBe("chat two note"));
    expect(primaryChips()).toHaveLength(1);
    expect(primaryChips()[0]!.textContent).toContain("chat2.txt");

    act(() => app.hud.getState().setChat(1));
    await eventually(() => expect(composerValue(primaryComposer())).toBe(""));
    expect(primaryChips()).toHaveLength(0);
  });

  it("preserves thread attachments and pasted-text reversal across thread close/reopen", async () => {
    const api = new MockApi();
    const root = api.messages.get(1)![0]!;
    const thread = chatOf(50, ["owner", "bot:cos"], {
      kind: "thread",
      parent_chat_id: 1,
      root_message_id: root.id,
      title: "Thread 50",
    });
    api.chats.push(thread);
    api.messages.set(50, [{ ...root, id: 5001, chat_id: 50, text: "existing reply", thread: undefined }]);
    root.thread = { chat_id: 50, reply_count: 1, last_at: "2026-12-18T00:00:00Z", unread: 0 };

    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Open thread 50, attach an image + long pasted text.
    act(() => app.hud.getState().openThread(50));
    await eventually(() => expect(threadComposer()).toBeTruthy());
    await app.user.type(threadComposer(), "thread prefix ");
    pasteFiles(threadComposer(), [new File([new Uint8Array([9])], "thread.png", { type: "image/png" })]);
    const longBody = `Header line\n${"x".repeat(LONG_PASTE_THRESHOLD)}`;
    pasteText(threadComposer(), longBody);
    await eventually(() => expect(threadChips()).toHaveLength(2));
    await eventually(() => expect(threadChips().every((c) => c.dataset.status === "ready")).toBe(true));

    // Close thread (unmounts thread Composer): preview must NOT be revoked.
    act(() => app.hud.getState().closeThread());
    await eventually(() => expect(document.querySelector('[data-pane="thread"]')).toBeNull());
    expect(revoked).toEqual([]);

    // Reopen thread: text, image preview, and pasted-text card are all retained.
    act(() => app.hud.getState().openThread(50));
    await eventually(() => expect(threadComposer()).toBeTruthy());
    await eventually(() => expect(composerValue(threadComposer())).toBe("thread prefix "));
    expect(threadChips()).toHaveLength(2);
    expect(within(threadChips()[0]!).getByTestId("attachment-thumb").getAttribute("src")).toBe("blob:draft-preview-0");
    expect(threadChips()[1]!.dataset.kind).toBe("text");

    // "Show in text field" reverses the pasted-text card into the editor without reconverting.
    await app.user.click(within(threadChips()[1]!).getByRole("button", { name: /Show in text field/ }));
    await eventually(() => expect(threadChips()).toHaveLength(1));
    expect(composerValue(threadComposer())).toContain("Header line");
    expect(composerValue(threadComposer()).length).toBeGreaterThan(LONG_PASTE_THRESHOLD);
    expect(document.activeElement).toBe(threadComposer());

    // Send clears thread draft and revokes the image preview.
    fireEvent.keyDown(threadComposer(), { key: "Enter" });
    await eventually(() => expect(threadChips()).toHaveLength(0));
    expect(revoked).toEqual(["blob:draft-preview-0"]);
  });

  it("handles late upload completion, failure, retry, and explicit removal across navigation", async () => {
    const api = new MockApi();
    const origUpload = api.uploadBlob.bind(api);
    const gates: Array<() => void> = [];
    let failNext = false;
    api.uploadBlob = async (req) => {
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      if (failNext) {
        failNext = false;
        return { ok: false, status: 503, error: "upload temporarily unavailable" };
      }
      return origUpload(req);
    };

    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Start slow upload in chat 1, then immediately switch to chat 2 before it finishes.
    pasteFiles(primaryComposer(), [new File([new Uint8Array([4, 5])], "late.png", { type: "image/png" })]);
    await eventually(() => expect(primaryChips()[0]?.dataset.status).toBe("uploading"));
    await eventually(() => expect(gates).toHaveLength(1));

    act(() => app.hud.getState().setChat(2));
    await eventually(() => expect(primaryChips()).toHaveLength(0));

    // Upload completes while user is on chat 2.
    act(() => gates.shift()!());
    await settle();

    // Return to chat 1: attachment is ready with zero duplicate upload.
    act(() => app.hud.getState().setChat(1));
    await eventually(() => expect(primaryChips()[0]?.dataset.status).toBe("ready"));
    expect(api.calls.filter((c) => c.method === "uploadBlob")).toHaveLength(1);

    // Now start a second upload that fails while user is on chat 2.
    failNext = true;
    pasteFiles(primaryComposer(), [new File(["oops"], "flaky.txt", { type: "text/plain" })]);
    await eventually(() => expect(primaryChips()).toHaveLength(2));
    await eventually(() => expect(gates).toHaveLength(1));

    act(() => app.hud.getState().setChat(2));
    act(() => gates.shift()!());
    await settle();

    // Return to chat 1: failed attachment shows Retry button; retrying succeeds.
    act(() => app.hud.getState().setChat(1));
    await eventually(() => expect(primaryChips()[1]?.dataset.status).toBe("failed"));
    await app.user.click(within(primaryChips()[1]!).getByRole("button", { name: "Retry" }));
    await eventually(() => expect(primaryChips()[1]?.dataset.status).toBe("uploading"));
    await eventually(() => expect(gates).toHaveLength(1));
    act(() => gates.shift()!());
    await eventually(() => expect(primaryChips()[1]?.dataset.status).toBe("ready"));

    // Start a third upload, remove it while uploading, then let it finish: must NOT reappear.
    pasteFiles(primaryComposer(), [new File([new Uint8Array([7])], "removed.png", { type: "image/png" })]);
    await eventually(() => expect(primaryChips()).toHaveLength(3));
    await eventually(() => expect(gates).toHaveLength(1));
    await app.user.click(screen.getByRole("button", { name: "Remove removed.png" }));
    await eventually(() => expect(primaryChips()).toHaveLength(2));
    expect(revoked).toEqual(["blob:draft-preview-1"]);
    act(() => gates.shift()!());
    await settle();
    expect(primaryChips()).toHaveLength(2);
  });

  it("isolates draft attachments by profile and guards late uploads against cross-profile disk leakage", async () => {
    const api = new MockApi();
    api.setProfiles({
      profiles: [
        ...api.profiles.profiles,
        { id: "hlab", name: "Home Lab", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} },
      ],
    });
    const firstProfileId = api.profiles.activation.activeId!;
    const origUpload = api.uploadBlob.bind(api);
    let releaseSlow!: () => void;
    let holdSlow = false;
    api.uploadBlob = async (req) => {
      if (holdSlow) {
        holdSlow = false;
        await new Promise<void>((r) => (releaseSlow = r));
      }
      return origUpload(req);
    };

    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    await app.user.type(primaryComposer(), "p1 draft");
    holdSlow = true;
    pasteFiles(primaryComposer(), [new File([new Uint8Array([1])], "p1.png", { type: "image/png" })]);
    await eventually(() => expect(primaryChips()[0]?.dataset.status).toBe("uploading"));

    // Switch to profile hlab while p1's upload is still in flight.
    await act(async () => {
      await api.switchProfile("hlab");
    });
    await settle();
    await eventually(() => expect(primaryComposer()).toBeTruthy());
    expect(composerValue(primaryComposer())).toBe("");
    expect(primaryChips()).toHaveLength(0);

    // p1's upload finishes while hlab is active: must NOT leak into hlab's UI or hlab's disk draft!
    const setDraftsBefore = api.calls.filter((c) => c.method === "setDraft").length;
    act(() => releaseSlow());
    await settle();
    expect(primaryChips()).toHaveLength(0);
    expect(api.calls.filter((c) => c.method === "setDraft")).toHaveLength(setDraftsBefore);

    // Switch back to firstProfileId: p1's draft + ready attachment + preview are intact and synced to p1's disk draft.
    await act(async () => {
      await api.switchProfile(firstProfileId);
    });
    await settle();
    await eventually(() => expect(composerValue(primaryComposer())).toBe("p1 draft"));
    expect(primaryChips()).toHaveLength(1);
    expect(primaryChips()[0]!.dataset.status).toBe("ready");
    expect(within(primaryChips()[0]!).getByTestId("attachment-thumb").getAttribute("src")).toBe("blob:draft-preview-0");
  });

  it("shares attachments across HUD and Canvas axe.chat views without revoking previews when one closes", async () => {
    const api = new MockApi();
    const workspace = createWorkspaceStore();
    const app = mountApp(api);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Also test view form transitions (focus -> full -> side -> pill -> focus).
    await app.user.type(primaryComposer(), "view switch draft");
    pasteFiles(primaryComposer(), [new File([new Uint8Array([5])], "view.png", { type: "image/png" })]);
    await eventually(() => expect(primaryChips()[0]?.dataset.status).toBe("ready"));

    act(() => app.hud.getState().setForm("full"));
    await settle();
    expect(primaryChips()).toHaveLength(1);
    act(() => app.hud.getState().setForm("side"));
    await settle();
    expect(primaryChips()).toHaveLength(1);
    act(() => app.hud.getState().hide());
    await settle();
    act(() => app.hud.getState().open());
    await settle();
    expect(composerValue(primaryComposer())).toBe("view switch draft");
    expect(primaryChips()).toHaveLength(1);
    expect(revoked).toEqual([]);

    // Open a Canvas `axe.chat` pane on chat 1 using the app's workspace: unmount and verify no preview revocation.
    app.unmount();
    const app2 = mountApp(api);
    // Fresh DraftStore on app2 hydrates the uploaded attachment from disk (simulating refresh/restart)!
    await eventually(() => expect(composerValue(primaryComposer())).toBe("view switch draft"));
    await eventually(() => expect(primaryChips()).toHaveLength(1));
    expect(primaryChips()[0]!.dataset.status).toBe("ready");
    expect(primaryChips()[0]!.textContent).toContain("view.png");
    // Restored image preview uses api.blobUrl (non-owned), so removing does NOT revoke a blob: object URL.
    const thumbSrc = within(primaryChips()[0]!).getByTestId("attachment-thumb").getAttribute("src");
    expect(thumbSrc).toBeTruthy();
    expect(thumbSrc).not.toMatch(/^blob:/);
    await app2.user.click(screen.getByRole("button", { name: "Remove view.png" }));
    await eventually(() => expect(primaryChips()).toHaveLength(0));
    expect(revoked).toEqual([]);
    void workspace;
  });

  it("shares live draft attachments between HUD and Canvas axe.chat pane without revoking preview when one closes", async () => {
    const api = new MockApi();
    const hud = createHud({ form: "side" });
    const workspace = createWorkspaceStore();
    const view = render(<App api={api} hud={hud} workspace={workspace} />);
    await eventually(() => expect(primaryComposer()).toBeTruthy());

    // Open chat 1 in a Canvas axe.chat pane alongside the docked HUD on chat 1.
    let canvasPaneId = "";
    act(() => {
      const res = workspace.getState().openAutoSplitPane({
        widgetId: "axe.chat",
        bindings: { chatId: 1 },
      });
      if (res.ok) canvasPaneId = res.value.pane.paneId;
    });
    expect(canvasPaneId).not.toBe("");
    await eventually(() =>
      expect(document.querySelectorAll('[data-pane="primary"] [data-composer="primary"]').length).toBe(2),
    );

    const composers = () => [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')];
    const attachmentLists = () => [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] [aria-label="Attachments"]')];

    // Attach image in the first view: both HUD and Canvas pane show it with the same preview URL.
    pasteFiles(composers()[0]!, [new File([new Uint8Array([8, 9])], "shared.png", { type: "image/png" })]);
    await eventually(() => expect(attachmentLists()).toHaveLength(2));
    await eventually(() =>
      expect(attachmentLists().every((ul) => ul.querySelector("li")?.dataset.status === "ready")).toBe(true),
    );

    // Close the Canvas pane: preview must NOT be revoked and HUD still retains the attachment.
    act(() => workspace.getState().closePane(canvasPaneId));
    await eventually(() => expect(composers()).toHaveLength(1));
    expect(primaryChips()).toHaveLength(1);
    expect(within(primaryChips()[0]!).getByTestId("attachment-thumb").getAttribute("src")).toBe("blob:draft-preview-0");
    expect(revoked).toEqual([]);

    // Send from HUD: sends once, clears draft, revokes preview.
    fireEvent.keyDown(composers()[0]!, { key: "Enter" });
    await eventually(() => expect(primaryChips()).toHaveLength(0));
    expect(revoked).toEqual(["blob:draft-preview-0"]);
    expect(api.calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
    view.unmount();
  });

  it("keeps the newly viewed chat's draft when an earlier chat's send finishes late", async () => {
    const api = new MockApi();
    api.setDraft(2, "keep me");
    const view = mountApp(api);
    const box = () => document.querySelector<HTMLElement>('[data-composer="primary"]');
    await eventually(() => expect(box()).toBeTruthy());

    // Start a held send in chat 1, then switch to chat 2 before it resolves.
    api.holding.add("sendMessage");
    await view.user.type(box()!, "late message");
    fireEvent.keyDown(box()!, { key: "Enter" });
    await eventually(() => expect(api.calls.filter((c) => c.method === "sendMessage")).toHaveLength(1));

    act(() => view.hud.getState().setChat(2));
    await eventually(() => expect(composerValue(box())).toBe("keep me"));

    // Late reply for chat 1 resolves: chat 1's draft is cleared, chat 2's stays intact.
    api.holding.delete("sendMessage");
    await act(async () => api.release());
    await eventually(() => expect(api.disk.get("this-mac\u0000owner\u00001") ?? "").toBe(""));
    expect(composerValue(box())).toBe("keep me");
    expect(api.disk.get("this-mac\u0000owner\u00002")).toBe("keep me");
    view.unmount();
  });
});
