// @vitest-environment jsdom
/**
 * Unit & integration regression tests for canonical `blob:<sha256>` Markdown
 * image rendering across canvas presets (`axe.doc`, `axe.task`) and safe URL
 * handling:
 * - Canonical `blob:<64-hex>` passes `canvasMarkdownUrlTransform` and resolves
 *   via `api.blobUrl(sha256)` (`axe-blob://blob/<sha256>`)
 * - Existing `/api/blobs/<sha>` and `/b/<sha>` paths + same-origin server URLs
 *   continue to resolve; third-party origins are never rewritten to local blobs
 * - Browser object URLs (`blob:https://...`), malformed `blob:` refs,
 *   unsupported schemes (`javascript:`, `data:`, `file:`, `axe-blob:`),
 *   embedded credentials, and raw HTML are rejected without sanitizer bypass
 * - Missing/denied blobs show an accessible fallback with usable alt text
 * - Click-to-pane routing opens `axe.blob` on blob images and blob links
 * - Historical doc versions, focused reading mode, profile switch, and
 *   `axe.task` specs all use the same safe resolver
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocBody, DocVersion, Task } from "@axe-os/api-types";
import { FakeMic, MockApi, chatOf } from "../../test/mock-api";
import "../../test/render";
import { AxeContext } from "../api";
import { App } from "../app";
import { ProfileIdContext } from "../draft-store";
import { HudContext, createHud } from "../hud-store";
import { createWorkspaceStore } from "../workspace-store";
import {
  CanvasMarkdownImage,
  canvasMarkdownUrlTransform,
  isSafeAxeRefUrl,
  parseCanonicalBlobRef,
  resolveMarkdownImage,
} from "./markdown-media";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SHA_V1 = "1".repeat(64);

function mountCanvasApp(opts: {
  docs?: Record<string, DocBody>;
  logs?: Record<string, DocVersion[]>;
  tasks?: Task[];
  serverHost?: string;
  serverUrl?: string;
}) {
  const api = new MockApi();
  if (opts.serverHost !== undefined || opts.serverUrl !== undefined) {
    api.state = {
      ...api.state,
      ...(opts.serverHost !== undefined ? { host: opts.serverHost } : {}),
      ...(opts.serverUrl !== undefined ? { serverUrl: opts.serverUrl } : {}),
    };
  }
  api.chats = [chatOf(1, ["owner", "bot:cos"])];
  if (opts.docs) {
    for (const [k, v] of Object.entries(opts.docs)) api.docs.set(k, v);
  }
  if (opts.logs) {
    for (const [k, v] of Object.entries(opts.logs)) api.docLogs.set(k, v);
  }
  if (opts.tasks) {
    for (const t of opts.tasks) api.tasks.set(t.id, t);
  }
  const hud = createHud({ form: "side", chatId: 1 });
  const workspace = createWorkspaceStore();
  const rendered = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { api, hud, workspace, ...rendered };
}

async function openPane(
  workspace: ReturnType<typeof createWorkspaceStore>,
  widgetId: "axe.doc" | "axe.task",
  bindings: Record<string, unknown>,
  config?: Record<string, unknown>,
): Promise<string> {
  await screen.findByTestId("chrome-search");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  let paneId = "";
  act(() => {
    const res = workspace.getState().splitPaneManual({
      widgetId,
      bindings,
      ...(config ? { config } : {}),
      position: "replace",
      focus: true,
    });
    if (!res.ok) throw new Error(res.error.message);
    paneId = res.value.pane.paneId;
  });
  return paneId;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("markdown-media helpers", () => {
  it("parses only strict canonical blob:<64-hex> references and rejects browser object URLs", () => {
    expect(parseCanonicalBlobRef(`blob:${SHA_A}`)).toBe(SHA_A);
    expect(parseCanonicalBlobRef(`BLOB:${SHA_A.toUpperCase()}`)).toBe(SHA_A);
    expect(parseCanonicalBlobRef(`  blob:${SHA_A}  `)).toBe(SHA_A);

    for (const bad of [
      "",
      undefined,
      null,
      `blob:${SHA_A.slice(1)}`,
      `blob:${SHA_A}0`,
      `blob:${"g".repeat(64)}`,
      `blob:${SHA_A}/extra.png`,
      `blob:${SHA_A}?token=secret`,
      "blob:https://evil.test/550e8400-e29b-41d4-a716-446655440000",
      "blob:http://127.0.0.1:8790/550e8400-e29b-41d4-a716-446655440000",
      "blob:null/550e8400-e29b-41d4-a716-446655440000",
      `axe-blob://blob/${SHA_A}`,
      "javascript:alert(1)",
      "data:image/png;base64,iVBORw0KGgo=",
      "file:///etc/passwd",
    ]) {
      expect(parseCanonicalBlobRef(bad)).toBeNull();
    }
  });

  it("transforms safe URLs and strips unsafe schemes, credentials, and browser object URLs", () => {
    expect(canvasMarkdownUrlTransform(`blob:${SHA_A.toUpperCase()}`, "src")).toBe(`blob:${SHA_A}`);
    expect(canvasMarkdownUrlTransform(`/api/blobs/${SHA_A}`, "src")).toBe(`/api/blobs/${SHA_A}`);
    expect(canvasMarkdownUrlTransform(`/b/${SHA_A}/chart.png`, "src")).toBe(`/b/${SHA_A}/chart.png`);
    expect(canvasMarkdownUrlTransform("https://example.com/pic.png", "src")).toBe("https://example.com/pic.png");

    for (const denied of [
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
      `axe-blob://blob/${SHA_A}`,
      "blob:https://evil.test/550e8400-e29b-41d4-a716-446655440000",
      "blob:short",
      `//evil.example/api/blobs/${SHA_A}`,
      "https://user:secret@example.com/pic.png",
      "mailto:owner@example.com",
    ]) {
      expect(canvasMarkdownUrlTransform(denied, "src")).toBe("");
    }

    expect(canvasMarkdownUrlTransform(`blob:${SHA_A}`, "href")).toBe(`blob:${SHA_A}`);
    expect(canvasMarkdownUrlTransform("doc:guides/test.md", "href")).toBe("doc:guides/test.md");
    expect(canvasMarkdownUrlTransform("task:42", "href")).toBe("task:42");
    expect(canvasMarkdownUrlTransform("blob:https://evil.test/123", "href")).toBe("");
    expect(canvasMarkdownUrlTransform("javascript:alert(1)", "href")).toBe("");
    expect(isSafeAxeRefUrl(`blob:${SHA_A}`)).toBe(true);
    expect(isSafeAxeRefUrl("blob:https://evil.test/123")).toBe(false);
  });

  it("resolves canonical, relative, and same-origin blob paths while preserving origin boundaries", () => {
    const blobUrl = (sha: string) => `axe-blob://blob/${sha}`;
    const serverUrl = "http://axe.local:8790";

    expect(resolveMarkdownImage(`blob:${SHA_A}`, serverUrl, blobUrl)).toEqual({
      kind: "blob",
      sha256: SHA_A,
      src: `axe-blob://blob/${SHA_A}`,
    });
    expect(resolveMarkdownImage(`/api/blobs/${SHA_B}`, serverUrl, blobUrl)).toEqual({
      kind: "blob",
      sha256: SHA_B,
      src: `axe-blob://blob/${SHA_B}`,
    });
    expect(resolveMarkdownImage(`/b/${SHA_C}/chart.svg?exp=1&sig=2`, serverUrl, blobUrl)).toEqual({
      kind: "blob",
      sha256: SHA_C,
      src: `axe-blob://blob/${SHA_C}`,
    });
    expect(resolveMarkdownImage(`http://axe.local:8790/api/blobs/${SHA_A}`, serverUrl, blobUrl)).toEqual({
      kind: "blob",
      sha256: SHA_A,
      src: `axe-blob://blob/${SHA_A}`,
    });
    // Different origin must NOT be rewritten to active profile's axe-blob://.
    expect(resolveMarkdownImage(`https://third-party.example/api/blobs/${SHA_A}`, serverUrl, blobUrl)).toEqual({
      kind: "external",
      src: `https://third-party.example/api/blobs/${SHA_A}`,
    });
    expect(resolveMarkdownImage("https://user:pw@axe.local:8790/api/blobs/" + SHA_A, serverUrl, blobUrl)).toEqual({
      kind: "invalid",
    });
  });

  it("resolves active server blob-host URLs (b.<host> and b-<host>) with strict scheme, port, and host boundaries", () => {
    const blobUrl = (sha: string) => `axe-blob://blob/${sha}`;

    // Dot-separated LAN blob host (`b.<host>`).
    expect(
      resolveMarkdownImage(
        `http://b.axe.example/b/${SHA_A}/shot.png?exp=1893456000&sig=deadbeef`,
        "http://axe.example",
        blobUrl,
      ),
    ).toEqual({
      kind: "blob",
      sha256: SHA_A,
      src: `axe-blob://blob/${SHA_A}`,
    });
    expect(
      resolveMarkdownImage(`http://b.axe.example/api/blobs/${SHA_B}`, "http://axe.example", blobUrl),
    ).toEqual({
      kind: "blob",
      sha256: SHA_B,
      src: `axe-blob://blob/${SHA_B}`,
    });

    // Dash-separated cloud tenant blob host (`b-<host>`).
    expect(
      resolveMarkdownImage(
        `https://b-u123.example.app/b/${SHA_A}/shot.png`,
        "https://u123.example.app",
        blobUrl,
      ),
    ).toEqual({
      kind: "blob",
      sha256: SHA_A,
      src: `axe-blob://blob/${SHA_A}`,
    });

    // Port preservation: exact port matches; mismatched port or scheme does NOT rewrite.
    expect(
      resolveMarkdownImage(`http://b.axe.example:8080/b/${SHA_A}`, "http://axe.example:8080", blobUrl),
    ).toEqual({
      kind: "blob",
      sha256: SHA_A,
      src: `axe-blob://blob/${SHA_A}`,
    });
    for (const mismatch of [
      `http://b.axe.example:9090/b/${SHA_A}`,
      `http://b.axe.example/b/${SHA_A}`,
      `https://b.axe.example:8080/b/${SHA_A}`,
    ]) {
      expect(resolveMarkdownImage(mismatch, "http://axe.example:8080", blobUrl)).toEqual({
        kind: "external",
        src: mismatch,
      });
    }
    expect(
      resolveMarkdownImage(`https://b.axe.example/b/${SHA_A}`, "http://axe.example", blobUrl),
    ).toEqual({
      kind: "external",
      src: `https://b.axe.example/b/${SHA_A}`,
    });
    expect(
      resolveMarkdownImage(`http://b-u123.example.app/b/${SHA_A}/shot.png`, "https://u123.example.app", blobUrl),
    ).toEqual({
      kind: "external",
      src: `http://b-u123.example.app/b/${SHA_A}/shot.png`,
    });

    // Third-party and lookalike origins are NEVER rewritten to local blobs.
    for (const untrusted of [
      `https://b.axe.example.evil.com/b/${SHA_A}`,
      `http://b.axe.example.evil.com/b/${SHA_A}`,
      `https://evil.example/b/${SHA_A}`,
      `http://other.axe.example/b/${SHA_A}`,
      `http://b.other.example/b/${SHA_A}`,
      `http://b.axe.example/not-a-blob/${SHA_A}`,
    ]) {
      expect(resolveMarkdownImage(untrusted, "http://axe.example", blobUrl)).toEqual({
        kind: "external",
        src: untrusted,
      });
    }

    // IP literal server host does not synthesize a `b.<ip>` blob host (and `b.127.0.0.1` is invalid per WHATWG URL).
    expect(
      resolveMarkdownImage(`http://b.127.0.0.1:8790/b/${SHA_A}`, "http://127.0.0.1:8790", blobUrl),
    ).toEqual({
      kind: "invalid",
    });

    // Embedded credentials on the blob host are rejected as invalid.
    expect(
      resolveMarkdownImage(`http://user:pw@b.axe.example/b/${SHA_A}`, "http://axe.example", blobUrl),
    ).toEqual({
      kind: "invalid",
    });
  });
});

describe("canvas Markdown canonical blob rendering", () => {
  it("renders canonical blob:<sha>, /api/blobs, and /b images safely, blocks unsafe schemes, handles errors, and routes clicks to axe.blob", async () => {
    const md = [
      "# Visual Proposal",
      "",
      `![Canonical proposal](blob:${SHA_A})`,
      `![API blob](/api/blobs/${SHA_B})`,
      `![Short blob](/b/${SHA_C}/chart.png)`,
      "![Remote image](https://example.com/diagram.png)",
      "![Bad JS](javascript:alert(1))",
      "![Bad Data](data:image/svg+xml,<svg/>)",
      "![Bad File](file:///etc/passwd)",
      "![Bad Object URL](blob:https://evil.test/550e8400-e29b-41d4-a716-446655440000)",
      "![Bad Short Blob](blob:1234)",
      `![Raw Scheme](axe-blob://blob/${SHA_A})`,
      '<img src="javascript:alert(1)" alt="Raw HTML" />',
      "",
      `[Open blob link](blob:${SHA_A})`,
    ].join("\n\n");

    const { hud, workspace } = mountCanvasApp({
      docs: {
        "proposals/visual.md": {
          path: "proposals/visual.md",
          kind: "file",
          version: "v2",
          content: md,
        },
      },
    });

    const paneId = await openPane(workspace, "axe.doc", { path: "proposals/visual.md" });
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);

    await waitFor(() => {
      expect(docRoot.querySelector('[data-doc-kind="markdown"]')).toBeTruthy();
    });

    // Valid images render as <img> with authenticated axe-blob:// URLs (no credentials).
    const canonicalImg = docRoot.querySelector<HTMLImageElement>(`img[alt="Canonical proposal"]`)!;
    const apiImg = docRoot.querySelector<HTMLImageElement>(`img[alt="API blob"]`)!;
    const shortImg = docRoot.querySelector<HTMLImageElement>(`img[alt="Short blob"]`)!;
    const remoteImg = docRoot.querySelector<HTMLImageElement>(`img[alt="Remote image"]`)!;

    expect(canonicalImg).toBeTruthy();
    expect(canonicalImg.getAttribute("src")).toBe(`axe-blob://blob/${SHA_A}`);
    expect(apiImg.getAttribute("src")).toBe(`axe-blob://blob/${SHA_B}`);
    expect(shortImg.getAttribute("src")).toBe(`axe-blob://blob/${SHA_C}`);
    expect(remoteImg.getAttribute("src")).toBe("https://example.com/diagram.png");

    // Unsupported/malformed sources never render as <img> and preserve usable alt text.
    for (const blockedAlt of [
      "Bad JS",
      "Bad Data",
      "Bad File",
      "Bad Object URL",
      "Bad Short Blob",
      "Raw Scheme",
    ]) {
      expect(docRoot.querySelector(`img[alt="${blockedAlt}"]`)).toBeNull();
      const fallback = docRoot.querySelector(`[data-blob-image="invalid"][aria-label="${blockedAlt}"]`);
      expect(fallback).toBeTruthy();
      expect(fallback?.textContent).toContain(blockedAlt);
    }
    // Raw HTML is never executed or rendered.
    expect(docRoot.querySelector(`img[alt="Raw HTML"]`)).toBeNull();

    // Missing/denied blob error transitions to graceful fallback with usable alt text.
    fireEvent.error(apiImg);
    await waitFor(() => {
      const missing = docRoot.querySelector(`[data-blob-image="missing"][data-sha256="${SHA_B}"]`);
      expect(missing).toBeTruthy();
      expect(missing?.getAttribute("aria-label")).toBe("API blob");
      expect(missing?.textContent).toContain("File not found");
    });

    // Clicking a canonical blob image previews it; ⌘-click opens an `axe.blob` pane.
    fireEvent.click(canonicalImg);
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "blob", sha256: SHA_A }));
    expect(Object.values(workspace.getState().panes).some((p) => p.widgetId === "axe.blob")).toBe(false);
    fireEvent.click(canonicalImg, { metaKey: true });
    await waitFor(() => {
      const blobPane = Object.values(workspace.getState().panes).find(
        (p) => p.widgetId === "axe.blob" && p.bindings.sha256 === SHA_A,
      );
      expect(blobPane).toBeTruthy();
    });

    // Canonical `blob:<sha>` hyperlink preserves href and routes to `axe.blob`.
    const blobLink = docRoot.querySelector<HTMLAnchorElement>(`a[href="blob:${SHA_A}"]`);
    expect(blobLink).toBeTruthy();
  });

  it("updates canonical blob images across historical doc versions and keeps them rendered in focused reading mode", async () => {
    const { workspace } = mountCanvasApp({
      docs: {
        "reports/gallery.md": {
          path: "reports/gallery.md",
          kind: "file",
          version: "v2-current",
          content: `# Gallery\n\n![Current shot](blob:${SHA_A})\n`,
        },
        "reports/gallery.md@v1-older": {
          path: "reports/gallery.md",
          kind: "file",
          version: "v1-older",
          content: `# Gallery\n\n![Older shot](blob:${SHA_V1})\n`,
        },
      },
      logs: {
        "reports/gallery.md": [
          { version: "v2-current", at: "2026-12-19T02:00:00Z", author: "bot:axe-os", message: "v2" },
          { version: "v1-older", at: "2026-12-18T02:00:00Z", author: "bot:axe-os", message: "v1" },
        ],
      },
    });

    const paneId = await openPane(workspace, "axe.doc", { path: "reports/gallery.md" });
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);

    await waitFor(() => {
      expect(docRoot.querySelector<HTMLImageElement>('img[alt="Current shot"]')?.getAttribute("src")).toBe(
        `axe-blob://blob/${SHA_A}`,
      );
    });

    // Switch to historical version v1.
    const v1Btn = docRoot.querySelector<HTMLButtonElement>('button[title="v1-older"]')!;
    fireEvent.click(v1Btn);

    await waitFor(() => {
      expect(docRoot.querySelector<HTMLImageElement>('img[alt="Older shot"]')?.getAttribute("src")).toBe(
        `axe-blob://blob/${SHA_V1}`,
      );
    });

    // Toggle focused reading mode; image stays rendered.
    act(() => {
      workspace.getState().configurePane(paneId, { mode: "patch", config: { readingMode: true } });
    });
    expect(docRoot.querySelector<HTMLImageElement>('img[alt="Older shot"]')?.getAttribute("src")).toBe(
      `axe-blob://blob/${SHA_V1}`,
    );
  });

  it("resets image error state and remounts blob images across profile switches", async () => {
    const api = new MockApi();
    const hud = createHud({ form: "side", chatId: 1 });
    const { container, rerender } = render(
      <AxeContext.Provider value={api}>
        <HudContext.Provider value={hud}>
          <ProfileIdContext.Provider value="profile-a">
            <CanvasMarkdownImage src={`blob:${SHA_A}`} alt="Profile shot" />
          </ProfileIdContext.Provider>
        </HudContext.Provider>
      </AxeContext.Provider>,
    );

    const imgBefore = container.querySelector<HTMLImageElement>('img[alt="Profile shot"]')!;
    expect(imgBefore).toBeTruthy();
    expect(imgBefore.getAttribute("src")).toBe(`axe-blob://blob/${SHA_A}`);

    // Simulate missing/denied on profile-a.
    fireEvent.error(imgBefore);
    await waitFor(() => {
      expect(container.querySelector('[data-blob-image="missing"]')).toBeTruthy();
    });

    // Switch profile -> error state clears and image remounts cleanly for profile-b.
    rerender(
      <AxeContext.Provider value={api}>
        <HudContext.Provider value={hud}>
          <ProfileIdContext.Provider value="profile-b">
            <CanvasMarkdownImage src={`blob:${SHA_A}`} alt="Profile shot" />
          </ProfileIdContext.Provider>
        </HudContext.Provider>
      </AxeContext.Provider>,
    );

    await waitFor(() => {
      const imgAfter = container.querySelector<HTMLImageElement>('img[alt="Profile shot"]');
      expect(imgAfter).toBeTruthy();
      expect(imgAfter?.getAttribute("src")).toBe(`axe-blob://blob/${SHA_A}`);
      expect(container.querySelector('[data-blob-image="missing"]')).toBeNull();
    });
  });

  describe("draws an embed by the type its blob is stored with", () => {
    /** An embed whose picture did not load, as for every blob that is none. */
    async function embed(type: string | null, name = "Launch clip") {
      const api = new MockApi();
      if (type !== null) api.blobMetas.set(SHA_A, { sha256: SHA_A, content_type: type, size: 2048 });
      const { container } = render(
        <AxeContext.Provider value={api}>
          <HudContext.Provider value={createHud({ form: "side", chatId: 1 })}>
            <CanvasMarkdownImage src={`blob:${SHA_A}`} alt={name} />
          </HudContext.Provider>
        </AxeContext.Provider>,
      );
      // A picture is asked for at once, with no read of its type first.
      expect(api.resourceReads.get(`blob.meta:${SHA_A}`)).toBeUndefined();
      fireEvent.error(container.querySelector("img")!);
      await waitFor(() => expect(container.querySelector("[data-blob-image]:not([data-blob-image='loading'])")).toBeTruthy());
      return container;
    }

    it.each([
      ["video/mp4", "video"],
      ["audio/mpeg; x=1", "audio"],
    ])("%s plays with the native controls and never by itself", async (type, tag) => {
      const box = await embed(type);
      const media = box.querySelector<HTMLMediaElement>(tag)!;
      expect(media.getAttribute("src")).toBe(`axe-blob://blob/${SHA_A}`);
      expect(media.controls).toBe(true);
      expect(media.autoplay).toBe(false);
      expect(media.getAttribute("aria-label")).toBe("Launch clip");
      expect(box.querySelector("img")).toBeNull();
      expect(box.textContent).not.toMatch(/unavailable/i);
      fireEvent.error(media);
      expect(box.querySelector(tag)).toBeNull();
      expect(box.textContent).toBe(`Launch clip${tag === "video" ? "Video" : "Audio"} cannot be played`);
    });

    it("any other file is a row with its type and size", async () => {
      const box = await embed("application/pdf", "Report");
      const row = box.querySelector("button")!;
      expect(row.textContent).toBe("Reportapplication/pdf · 2.0 KiB");
      expect(row.getAttribute("data-link")).toBe(`blob:${SHA_A}`);
    });

    it("says what is wrong", async () => {
      const box = await embed("image/png");
      // Asked for once more: the server may have been away.
      fireEvent.error(box.querySelector("img")!);
      expect(box.textContent).toBe("Launch clipImage cannot be shown");
      expect((await embed(null)).textContent).toBe("Launch clipFile not found");
    });
  });

  it("renders canonical blob:<sha> images inside axe.task Markdown specifications", async () => {
    const { workspace } = mountCanvasApp({
      tasks: [
        {
          id: 901,
          title: "Inspect synthetic screenshot",
          state: "in_progress",
          owner: "bot:axe-os",
          agent: null,
          claimed_by: null,
          labels: ["axe-desktop"],
          repos: ["axe"],
          runs: 1,
          created_at: "2026-12-19T12:00:00Z",
          updated_at: "2026-12-19T12:00:00Z",
          not_before: null,
          status: "in_progress",
          waiting_on: [],
          deps: { blocked_by: [], blocks: [] },
          detail: `## Context\n\n![Task evidence](blob:${SHA_A})\n`,
        },
      ],
    });

    const paneId = await openPane(workspace, "axe.task", { taskId: 901 });
    const taskRoot = await screen.findByTestId(`task-preset-${paneId}`);

    await waitFor(() => {
      const img = taskRoot.querySelector<HTMLImageElement>('img[alt="Task evidence"]');
      expect(img).toBeTruthy();
      expect(img?.getAttribute("src")).toBe(`axe-blob://blob/${SHA_A}`);
    });
  });

  it("renders active-server blob-host images via axe-blob:// and opens axe.blob on click", async () => {
    const md = [
      "# Blob Host Gallery",
      "",
      `![LAN blob shot](http://b.axe.example/b/${SHA_A}/shot.png?exp=1893456000&sig=deadbeef)`,
      `![Lookalike shot](http://b.axe.example.evil.com/b/${SHA_B}/shot.png)`,
    ].join("\n\n");

    const { workspace } = mountCanvasApp({
      serverHost: "axe.example",
      serverUrl: "http://axe.example",
      docs: {
        "reports/blob-host.md": {
          path: "reports/blob-host.md",
          kind: "file",
          version: "v1",
          content: md,
        },
      },
    });

    const paneId = await openPane(workspace, "axe.doc", { path: "reports/blob-host.md" });
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);

    await waitFor(() => {
      const blobHostImg = docRoot.querySelector<HTMLImageElement>('img[alt="LAN blob shot"]');
      expect(blobHostImg).toBeTruthy();
      expect(blobHostImg?.getAttribute("src")).toBe(`axe-blob://blob/${SHA_A}`);
    });

    const lookalikeImg = docRoot.querySelector<HTMLImageElement>('img[alt="Lookalike shot"]');
    expect(lookalikeImg?.getAttribute("src")).toBe(`http://b.axe.example.evil.com/b/${SHA_B}/shot.png`);

    const blobHostImg = docRoot.querySelector<HTMLImageElement>('img[alt="LAN blob shot"]')!;
    fireEvent.click(blobHostImg, { metaKey: true });
    await waitFor(() => {
      const blobPane = Object.values(workspace.getState().panes).find(
        (p) => p.widgetId === "axe.blob" && p.bindings.sha256 === SHA_A,
      );
      expect(blobPane).toBeTruthy();
    });
  });
});

describe("an image while its pane reads again", () => {
  it("stays the same element when the doc is read again after a store change", async () => {
    const path = "guides/shot.md";
    const doc = (content: string): DocBody => ({ path, version: "v1", kind: "doc", content });
    const { api, workspace } = mountCanvasApp({ docs: { [path]: doc(`![Shot](blob:${SHA_A})\n\nBefore.`) } });
    await openPane(workspace, "axe.doc", { path });
    const img = await screen.findByAltText("Shot");
    api.docs.set(path, doc(`![Shot](blob:${SHA_A})\n\nAfter.`));
    act(() => api.emit({ type: "topics_changed", seq: 1, topics: ["docs"] }));
    await screen.findByText("After.", undefined, { timeout: 5000 });
    expect(screen.getByAltText("Shot")).toBe(img);
  });
});
