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
