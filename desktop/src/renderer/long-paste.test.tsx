// @vitest-environment jsdom
/**
 * Long plain-text paste to reversible composer attachments (task 3903):
 * threshold boundaries, exact UTF-8 Unicode/whitespace/code preservation,
 * non-destructive attachment over existing draft/selection, multiple cards,
 * image/file paste without double ingestion, Show in text field move semantics,
 * upload failure/retry/races, attachment limit preservation, and attachment-only
 * or draft+attachment sends across main and thread composers.
 */
import { createEvent, fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "../shared/api-types";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import {
  LONG_PASTE_MIME,
  LONG_PASTE_THRESHOLD,
  MAX_ATTACHMENTS,
  encodeUtf8,
  filenameOfPastedText,
  insertAtSelection,
  isLongPlainTextPaste,
  titleOfPastedText,
} from "./components/long-paste";

const composer = () => document.querySelector<HTMLTextAreaElement>('[data-pane="primary"] textarea[data-composer="primary"]')!;
const chips = () => [...document.querySelectorAll<HTMLLIElement>('[data-pane="primary"] [aria-label="Attachments"] li')];

function makePayload(header: string, minLen = LONG_PASTE_THRESHOLD): string {
  const padLen = Math.max(0, minLen - header.length);
  return header + "x".repeat(padLen);
}

function dispatchPaste(
  el: HTMLTextAreaElement,
  opts: { text?: string; files?: File[] },
): { defaultPrevented: boolean } {
  const files = opts.files ?? [];
  const text = opts.text ?? "";
  const ev = createEvent.paste(el, {
    clipboardData: {
      files,
      types: [...(files.length ? ["Files"] : []), ...(text ? ["text/plain"] : [])],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
  fireEvent(el, ev);
  return { defaultPrevented: ev.defaultPrevented };
}

describe("long-paste pure helpers", () => {
  it("checks below, at, and above threshold on the pasted payload alone", () => {
    expect(isLongPlainTextPaste("a".repeat(LONG_PASTE_THRESHOLD - 1))).toBe(false);
    expect(isLongPlainTextPaste("a".repeat(LONG_PASTE_THRESHOLD))).toBe(true);
    expect(isLongPlainTextPaste("a".repeat(LONG_PASTE_THRESHOLD + 1))).toBe(true);
  });

  it("derives safe truncated title from first meaningful line with fallback", () => {
    expect(titleOfPastedText("\n\n   # Handoff — Migration Plan  \nsecond line")).toBe("# Handoff — Migration Plan");
    expect(titleOfPastedText("   \n\t\r\n   ")).toBe("Pasted text");
    const longLine = "🚀 ".repeat(30);
    const title = titleOfPastedText(longLine, 20);
    expect(Array.from(title).length).toBeLessThanOrEqual(20);
    expect(title.endsWith("…")).toBe(true);
  });

  it("generates distinct safe filenames without collisions", () => {
    expect(filenameOfPastedText([])).toBe("pasted-text.txt");
    expect(filenameOfPastedText(["pasted-text.txt"])).toBe("pasted-text-2.txt");
    expect(filenameOfPastedText(["pasted-text.txt", "pasted-text-2.txt"])).toBe("pasted-text-3.txt");
  });

  it("inserts restored text at caret or replacing selection", () => {
    expect(insertAtSelection("hello world", "BIG", 6, 6)).toEqual({ text: "hello BIGworld", caret: 9 });
    expect(insertAtSelection("hello world", "BIG", 0, 5)).toEqual({ text: "BIG world", caret: 3 });
  });
});

describe("composer long plain-text paste", () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:preview-0");
    URL.revokeObjectURL = vi.fn();
  });
  it("keeps below-threshold pastes inline even with a long existing draft, and converts at/above threshold", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // Existing 3500-char draft + 1000-char paste -> payload < 4000 -> NOT converted.
    fireEvent.change(composer(), { target: { value: "d".repeat(3500) } });
    const shortRes = dispatchPaste(composer(), { text: "s".repeat(1000) });
    expect(shortRes.defaultPrevented).toBe(false);
    expect(chips()).toHaveLength(0);

    // 3999 chars -> below threshold -> NOT converted.
    const belowRes = dispatchPaste(composer(), { text: "b".repeat(LONG_PASTE_THRESHOLD - 1) });
    expect(belowRes.defaultPrevented).toBe(false);
    expect(chips()).toHaveLength(0);

    // Exact threshold (4000 chars) -> converted.
    const atRes = dispatchPaste(composer(), { text: makePayload("# Exact threshold\n", LONG_PASTE_THRESHOLD) });
    expect(atRes.defaultPrevented).toBe(true);
    await eventually(() => expect(chips()).toHaveLength(1));
    expect(chips()[0]!.dataset.kind).toBe("text");
    expect(chips()[0]!.textContent).toContain("# Exact threshold");

    // Above threshold (4001 chars) -> converted as second independent card.
    const aboveRes = dispatchPaste(composer(), { text: makePayload("# Above threshold\n", LONG_PASTE_THRESHOLD + 1) });
    expect(aboveRes.defaultPrevented).toBe(true);
    await eventually(() => expect(chips()).toHaveLength(2));
    expect(chips()[1]!.textContent).toContain("# Above threshold");
  });

  it("preserves exact Unicode, whitespace, CRLF/LF, and multiline code bytes through upload", async () => {
    const api = new MockApi();
    const uploaded: { name: string; mime: string; bytes: Uint8Array }[] = [];
    const origUpload = api.uploadBlob.bind(api);
    api.uploadBlob = async (req) => {
      uploaded.push({ name: req.name, mime: req.mime, bytes: new Uint8Array(req.bytes) });
      return origUpload(req);
    };
    mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    const raw =
      "  \n\t# 交接 Handoff 🚀\r\n" +
      "```ts\n" +
      "export function greet(name: string) {\n" +
      "  return `Hello, ${name} — café naïve 日本語`;\n" +
      "}\n" +
      "```\n" +
      "  leading and trailing spaces  \r\n" +
      "a".repeat(LONG_PASTE_THRESHOLD);

    dispatchPaste(composer(), { text: raw });
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("ready"));

    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.name).toBe("pasted-text.txt");
    expect(uploaded[0]!.mime).toBe(LONG_PASTE_MIME);
    expect(Array.from(uploaded[0]!.bytes)).toEqual(Array.from(encodeUtf8(raw)));
    expect(new TextDecoder().decode(uploaded[0]!.bytes)).toBe(raw);
    // Card title uses first meaningful line without changing payload.
    expect(chips()[0]!.textContent).toContain("# 交接 Handoff 🚀");
  });

  it("keeps existing draft, prior attachments, and active selection intact on conversion", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    fireEvent.change(composer(), { target: { value: "Review this selected part please" } });
    composer().focus();
    composer().setSelectionRange(12, 25); // "selected part"

    // Prior file attachment
    dispatchPaste(composer(), { files: [new File(["hello"], "prior.txt", { type: "text/plain" })] });
    await eventually(() => expect(chips()).toHaveLength(1));

    // Long text paste should NOT replace the selected text.
    const raw = makePayload("Long handoff body\n", LONG_PASTE_THRESHOLD + 50);
    dispatchPaste(composer(), { text: raw });
    await eventually(() => expect(chips()).toHaveLength(2));

    expect(composer().value).toBe("Review this selected part please");
    expect(composer().selectionStart).toBe(12);
    expect(composer().selectionEnd).toBe(25);
    expect(chips()[0]!.dataset.kind).toBe("file");
    expect(chips()[1]!.dataset.kind).toBe("text");
  });

  it("does not double-ingest text/plain when pasting an image or file with text alternatives", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    const img = new File([new Uint8Array([137, 80, 78, 71])], "clip.png", { type: "image/png" });
    dispatchPaste(composer(), { files: [img], text: makePayload("alt text ", LONG_PASTE_THRESHOLD + 100) });

    await eventually(() => expect(chips()).toHaveLength(1));
    expect(chips()[0]!.dataset.kind).toBe("image");
    expect(chips()[0]!.textContent).toContain("clip.png");
  });

  it("Show in text field moves exact text at caret/selection, removes only that card, focuses, and never reconverts", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    const firstRaw = makePayload("FIRST BLOCK\nline 2\n", LONG_PASTE_THRESHOLD);
    const secondRaw = makePayload("SECOND BLOCK\nline 2\n", LONG_PASTE_THRESHOLD);
    dispatchPaste(composer(), { text: firstRaw });
    dispatchPaste(composer(), { text: secondRaw });
    await eventually(() => expect(chips()).toHaveLength(2));
    await eventually(() => expect(chips().every((c) => c.dataset.status === "ready")).toBe(true));

    // Draft with active selection in the middle.
    fireEvent.change(composer(), { target: { value: "Before [REPLACE_ME] After" } });
    composer().focus();
    composer().setSelectionRange(7, 19); // "[REPLACE_ME]"

    // Restore only the first card.
    const firstRestore = within(chips()[0]!).getByRole("button", { name: /Show in text field/ });
    await app.user.click(firstRestore);

    // Exact move: inserted at selection, surrounding draft preserved, first card removed, second card kept.
    await eventually(() => expect(chips()).toHaveLength(1));
    expect(chips()[0]!.textContent).toContain("SECOND BLOCK");
    expect(composer().value).toBe(`Before ${firstRaw} After`);
    expect(document.activeElement).toBe(composer());
    expect(composer().selectionStart).toBe(7 + firstRaw.length);
    expect(composer().selectionEnd).toBe(7 + firstRaw.length);

    // Repeated editing remains normal and does not reconvert.
    fireEvent.change(composer(), { target: { value: composer().value + "!" } });
    expect(chips()).toHaveLength(1);
    expect(composer().value.endsWith("!")).toBe(true);
  });

  it("handles upload failure, retry, in-flight race on restore/remove, and attachment limit without losing text", async () => {
    const api = new MockApi();
    let mode: "fail" | "hold" | "ok" = "fail";
    let releaseHold!: () => void;
    const origUpload = api.uploadBlob.bind(api);
    api.uploadBlob = async (req) => {
      if (mode === "fail") return { ok: false, status: 500, error: "Upload failed" };
      if (mode === "hold") {
        await new Promise<void>((r) => (releaseHold = r));
      }
      return origUpload(req);
    };
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // 1. Upload fails -> card stays with error, Retry, and Show in text field; send is blocked.
    const raw1 = makePayload("Retryable handoff\n", LONG_PASTE_THRESHOLD);
    dispatchPaste(composer(), { text: raw1 });
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("failed"));
    expect(chips()[0]!.textContent).toContain("Upload failed");
    fireEvent.keyDown(composer(), { key: "Enter" });
    await eventually(() => expect(screen.getByRole("alert").textContent).toContain("Remove or retry failed attachments"));

    // Retry succeeds with exact bytes.
    mode = "ok";
    await app.user.click(within(chips()[0]!).getByRole("button", { name: "Retry" }));
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("ready"));

    // 2. Restore while upload is in flight -> late upload completion is ignored (no ghost card).
    mode = "hold";
    const raw2 = makePayload("In-flight restore\n", LONG_PASTE_THRESHOLD);
    dispatchPaste(composer(), { text: raw2 });
    await eventually(() => expect(chips()).toHaveLength(2));
    expect(chips()[1]!.dataset.status).toBe("uploading");

    await app.user.click(within(chips()[1]!).getByRole("button", { name: /Show in text field/ }));
    await eventually(() => expect(chips()).toHaveLength(1));
    expect(composer().value).toBe(raw2);

    // Resolve the stale upload -> card must NOT reappear.
    releaseHold();
    await new Promise((r) => setTimeout(r, 20));
    expect(chips()).toHaveLength(1);

    // 3. Remove while upload is in flight -> late upload completion is ignored.
    const raw3 = makePayload("In-flight remove\n", LONG_PASTE_THRESHOLD);
    dispatchPaste(composer(), { text: raw3 });
    await eventually(() => expect(chips()).toHaveLength(2));
    await app.user.click(within(chips()[1]!).getByRole("button", { name: /^Remove/ }));
    await eventually(() => expect(chips()).toHaveLength(1));
    releaseHold();
    await new Promise((r) => setTimeout(r, 20));
    expect(chips()).toHaveLength(1);

    // 4. Attachment limit (10) -> 11th long paste is kept in failed state and can still be restored.
    mode = "ok";
    fireEvent.change(composer(), { target: { value: "" } });
    for (let i = 1; i < MAX_ATTACHMENTS; i++) {
      dispatchPaste(composer(), { text: makePayload(`Item ${i}\n`, LONG_PASTE_THRESHOLD) });
    }
    await eventually(() => expect(chips()).toHaveLength(MAX_ATTACHMENTS));
    await eventually(() => expect(chips().every((c) => c.dataset.status === "ready")).toBe(true));

    const overflowRaw = makePayload("Overflow handoff\n", LONG_PASTE_THRESHOLD);
    dispatchPaste(composer(), { text: overflowRaw });
    await eventually(() => expect(chips()).toHaveLength(MAX_ATTACHMENTS + 1));
    const overflowCard = chips()[MAX_ATTACHMENTS]!;
    expect(overflowCard.dataset.status).toBe("failed");
    expect(overflowCard.textContent).toContain(`At most ${MAX_ATTACHMENTS} attachments`);

    // Text is NOT lost: user can restore it into the text field.
    await app.user.click(within(overflowCard).getByRole("button", { name: /Show in text field/ }));
    await eventually(() => expect(chips()).toHaveLength(MAX_ATTACHMENTS));
    expect(composer().value).toBe(overflowRaw);
  });

  it("sends attachment-only and draft+attachment messages in main and thread composers", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(composer()).toBeTruthy());

    // Attachment-only send in main chat.
    const rawMain = makePayload("Main attachment-only\n", LONG_PASTE_THRESHOLD);
    dispatchPaste(composer(), { text: rawMain });
    await eventually(() => expect(chips()[0]?.dataset.status).toBe("ready"));
    fireEvent.keyDown(composer(), { key: "Enter" });
    await eventually(() => expect(chips()).toHaveLength(0));

    const mainSent = api.messages.get(1)!.at(-1)!;
    expect(mainSent.text).toBe("");
    expect((mainSent.attachments as Attachment[]).map((a) => ({ name: a.name, mime: a.mime }))).toEqual([
      { name: "pasted-text.txt", mime: LONG_PASTE_MIME },
    ]);

    // Draft + attachment send in thread composer.
    const hello = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    await app.user.click(within(hello).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(document.querySelector('[data-pane="thread"] textarea[data-composer="thread"]')).toBeTruthy());
    const threadBox = document.querySelector<HTMLTextAreaElement>('[data-pane="thread"] textarea[data-composer="thread"]')!;
    const threadChips = () => [...document.querySelectorAll<HTMLLIElement>('[data-pane="thread"] [aria-label="Attachments"] li')];

    fireEvent.change(threadBox, { target: { value: "See attached handoff" } });
    dispatchPaste(threadBox, { text: makePayload("Thread handoff\n", LONG_PASTE_THRESHOLD) });
    await eventually(() => expect(threadChips()[0]?.dataset.status).toBe("ready"));
    fireEvent.keyDown(threadBox, { key: "Enter" });
    await eventually(() => expect(threadChips()).toHaveLength(0));

    const threadChat = api.chats.find((c) => c.kind === "thread")!;
    const threadSent = api.messages.get(threadChat.id)!.at(-1)!;
    expect(threadSent.text).toBe("See attached handoff");
    expect((threadSent.attachments as Attachment[]).map((a) => a.name)).toEqual(["pasted-text.txt"]);
  });
});
