// @vitest-environment jsdom
/**
 * Unit/integration verification for `axe.doc` code & plain-text rendering:
 * - Indented Python with underscores, asterisks, backticks, HTML-like strings,
 *   tabs, blank lines, and Unicode renders verbatim in CodeViewer (never Markdown)
 * - TS, JSON (verbatim whitespace), TOML, YAML (no frontmatter stripping), and
 *   HTML (never executed as active content) render in read-only CodeViewer
 * - Markdown docs retain ReactMarkdown headings, fences, frontmatter, and TOC
 * - Unknown plain text falls back to whitespace-preserving plain text
 * - Empty and large (> HIGHLIGHT_CHARS) files behave cleanly
 * - Version navigation switches rendered source via DataHub
 * - Exact copy through Main `api.copyText` without line numbers; Wrap persists
 * - Zero direct renderer `fetch` bypass
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HIGHLIGHT_CHARS } from "@axe-os/ui";
import type { DocBody, DocVersion } from "@axe-os/api-types";
import { FakeMic, MockApi, chatOf } from "../../../test/mock-api";
import "../../../test/render";
import { App } from "../../app";
import { createHud } from "../../hud-store";
import { createWorkspaceStore } from "../../workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SYNTHETIC_PYTHON = [
  '"""Synthetic module with _underscores_ and `backticks`."""',
  "",
  "class _WorkerPool:",
  "    def __init__(self, *args, **kwargs):",
  "\tself._items = list(args)",
  '\tself._markup = "<script>window.__executed = true</script><div>ok</div>"',
  '\tself._label = "café — 日本語 🚀"',
  "",
  "    def run_all(self, limit: int = 10) -> int:",
  "        # Keep *asterisks* and __dunder__ intact",
  "        return min(len(self._items), limit)",
  "",
].join("\n");

const SYNTHETIC_PYTHON_V1 = [
  "def legacy_worker():",
  "    return 'v1-output'",
  "",
].join("\n");

function mountDocApp(
  docs: Record<string, DocBody>,
  logs?: Record<string, DocVersion[]>,
) {
  const api = new MockApi();
  api.chats = [chatOf(1, ["owner", "bot:cos"])];
  for (const [k, v] of Object.entries(docs)) api.docs.set(k, v);
  if (logs) {
    for (const [k, v] of Object.entries(logs)) api.docLogs.set(k, v);
  }
  const hud = createHud({ form: "side", chatId: 1 });
  const workspace = createWorkspaceStore();
  const rendered = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { api, hud, workspace, ...rendered };
}

async function openDocPane(workspace: ReturnType<typeof createWorkspaceStore>, path: string): Promise<string> {
  await screen.findByTestId("chrome-search");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  let paneId = "";
  act(() => {
    const res = workspace.getState().splitPaneManual({
      widgetId: "axe.doc",
      bindings: { path },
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

describe("axe.doc source code & plain-text viewer", () => {
  it("renders Python as highlighted read-only code without Markdown transformation or HTML execution, and copies exact source without line numbers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { api, workspace } = mountDocApp({
      "tools/worker.py": {
        path: "tools/worker.py",
        kind: "file",
        version: "aaaa11112222",
        content: SYNTHETIC_PYTHON,
        size: SYNTHETIC_PYTHON.length,
        updated_at: "2026-12-19T00:00:00Z",
      },
    });

    const paneId = await openDocPane(workspace, "tools/worker.py");
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);

    await waitFor(() => {
      expect(docRoot.querySelector("[data-code-viewer]")).toBeTruthy();
    });

    const viewer = docRoot.querySelector<HTMLElement>("[data-code-viewer]")!;
    expect(viewer.getAttribute("data-doc-kind")).toBe("code");
    expect(viewer.getAttribute("data-language")).toBe("python");
    expect(viewer.querySelector("[data-code-language-label]")?.textContent).toBe("Python");

    // Syntax highlighting tokens present, no Markdown emphasis/strong/script tags.
    expect(viewer.querySelector(".hljs-keyword")).toBeTruthy();
    expect(viewer.querySelector("em, strong, script, iframe")).toBeNull();
    expect((window as unknown as { __executed?: boolean }).__executed).toBeUndefined();

    // Code textContent preserves exact source (tabs, blank lines, Unicode, underscores) without line numbers.
    const codeEl = viewer.querySelector("code")!;
    expect(codeEl.textContent).toBe(SYNTHETIC_PYTHON);
    expect(codeEl.textContent).not.toMatch(/^\s*1\s*"""/);

    // No Markdown TOC rail for source files.
    expect(docRoot.querySelector("[data-toc-rail]")).toBeNull();

    // Copy sends exact original source through Main api.copyText.
    const copyBtn = screen.getByRole("button", { name: "Copy tools/worker.py" });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyBtn.textContent).toBe("Copied");
    });
    expect(api.clipboard[0]).toBe(SYNTHETIC_PYTHON);

    // Wrap toggles aria-pressed, scroller data-wrap, and persists in pane config.
    const wrapBtn = screen.getByRole("button", { name: "Wrap" });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(wrapBtn);
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("true");
    expect(workspace.getState().panes[paneId]?.config.codeWrap).toBe(true);

    // Zero direct renderer network bypass.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders TS, verbatim JSON, TOML, YAML (preserving ---), and HTML safely as read-only code", async () => {
    const jsonRaw = '{"compact":true,\n  "keep_indent":  [1, 2]}\n';
    const yamlRaw = "---\nservice: worker\nreplicas: 2\n";
    const tomlRaw = '[package]\nname = "demo"\nversion = "0.1.0"\n';
    const htmlRaw = '<!doctype html>\n<script>window.__htmlRan = true;</script>\n<p onclick="bad()">Hi</p>\n';
    const tsRaw = "export const add = (a: number, b: number): number => a + b;\n";

    const { workspace } = mountDocApp({
      "src/math.ts": { path: "src/math.ts", kind: "file", version: "v1", content: tsRaw },
      "config/app.json": { path: "config/app.json", kind: "file", version: "v1", content: jsonRaw },
      "Cargo.toml": { path: "Cargo.toml", kind: "file", version: "v1", content: tomlRaw },
      "deploy/spec.yaml": { path: "deploy/spec.yaml", kind: "file", version: "v1", content: yamlRaw },
      "templates/snippet.html": { path: "templates/snippet.html", kind: "file", version: "v1", content: htmlRaw },
    });

    for (const [path, expectedLabel, expectedSource] of [
      ["src/math.ts", "TypeScript", tsRaw],
      ["config/app.json", "JSON", jsonRaw],
      ["Cargo.toml", "TOML", tomlRaw],
      ["deploy/spec.yaml", "YAML", yamlRaw],
      ["templates/snippet.html", "HTML", htmlRaw],
    ] as const) {
      const paneId = await openDocPane(workspace, path);
      const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);
      // HTML opens as its page; its code is behind Source.
      if (expectedLabel === "HTML") fireEvent.click(await within(docRoot).findByRole("tab", { name: "Source" }));
      await waitFor(() => {
        expect(docRoot.querySelector("[data-code-language-label]")?.textContent).toBe(expectedLabel);
      });
      const viewer = docRoot.querySelector<HTMLElement>("[data-code-viewer]")!;
      expect(viewer.querySelector("code")?.textContent).toBe(expectedSource);
      expect(docRoot.querySelector("script")).toBeNull();
    }
    expect((window as unknown as { __htmlRan?: boolean }).__htmlRan).toBeUndefined();
  });

  it("keeps Markdown rendering, frontmatter extraction, and TOC unchanged", async () => {
    const md = [
      "---",
      "owner: bot:cos",
      "---",
      "",
      "# Service Guide",
      "",
      "Intro with *emphasis* and `inline_code`.",
      "",
      "## Setup",
      "",
      "```python",
      "def greet():",
      "    return 'hi'",
      "```",
      "",
      "## Rollback",
      "Steps here.",
      "",
    ].join("\n");

    const { workspace } = mountDocApp({
      "guides/service.md": { path: "guides/service.md", kind: "file", version: "v1", content: md },
    });

    const paneId = await openDocPane(workspace, "guides/service.md");
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);
    await waitFor(() => {
      expect(docRoot.querySelector('[data-doc-kind="markdown"]')).toBeTruthy();
    });
    expect(docRoot.querySelector("[data-code-viewer]")).toBeNull();
    expect(docRoot.querySelector("h1")?.textContent).toBe("Service Guide");
    expect(docRoot.querySelector("em")?.textContent).toBe("emphasis");
    expect(docRoot.textContent).toContain("Frontmatter");
  });

  it("falls back to whitespace-preserving plain text for unknown extensions", async () => {
    const raw = "row_one\t_keep_underscores_\n\n  indented *stars* `ticks`\n";
    const { api, workspace } = mountDocApp({
      "notes/raw.weird": { path: "notes/raw.weird", kind: "file", version: "v1", content: raw },
    });

    const paneId = await openDocPane(workspace, "notes/raw.weird");
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);
    await waitFor(() => {
      expect(docRoot.querySelector('[data-doc-kind="text"]')).toBeTruthy();
    });
    expect(docRoot.querySelector("[data-code-language-label]")?.textContent).toBe("Plain text");
    expect(docRoot.querySelector("code")?.textContent).toBe(raw);
    expect(docRoot.querySelector("em, strong")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Copy notes/raw.weird" }));
    await waitFor(() => expect(api.clipboard[0]).toBe(raw));
  });

  it("handles empty files and large files with bounded highlighting", async () => {
    const line = "def synthetic_large(x):\n    return x * 2\n";
    const largeSource = line.repeat(Math.ceil((HIGHLIGHT_CHARS + 2048) / line.length));

    const { api, workspace } = mountDocApp({
      "src/empty.py": { path: "src/empty.py", kind: "file", version: "v1", content: "" },
      "src/large.py": { path: "src/large.py", kind: "file", version: "v1", content: largeSource },
    });

    const emptyId = await openDocPane(workspace, "src/empty.py");
    const emptyRoot = await screen.findByTestId(`doc-preset-${emptyId}`);
    await waitFor(() => {
      expect(emptyRoot.textContent).toContain("Empty file");
    });
    expect(emptyRoot.textContent).toContain("0 lines");
    fireEvent.click(screen.getByRole("button", { name: "Copy src/empty.py" }));
    await waitFor(() => expect(api.clipboard[0]).toBe(""));

    const largeId = await openDocPane(workspace, "src/large.py");
    const largeRoot = await screen.findByTestId(`doc-preset-${largeId}`);
    await waitFor(() => {
      expect(largeRoot.querySelector('[data-large-file="true"]')).toBeTruthy();
    });
    expect(largeRoot.textContent).toContain("Plain (large file)");
    // Bounded highlighting: no hljs token spans generated on oversized file.
    expect(largeRoot.querySelector(".hljs-keyword")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy src/large.py" }));
    await waitFor(() => expect(api.clipboard[0]).toBe(largeSource));
  });

  it("navigates doc versions in code view via DataHub without losing code formatting", async () => {
    const { workspace } = mountDocApp(
      {
        "tools/worker.py": { path: "tools/worker.py", kind: "file", version: "v2-abcdef01", content: SYNTHETIC_PYTHON },
        "tools/worker.py@v1-12345678": {
          path: "tools/worker.py",
          kind: "file",
          version: "v1-12345678",
          content: SYNTHETIC_PYTHON_V1,
        },
      },
      {
        "tools/worker.py": [
          { version: "v2-abcdef01", at: "2026-12-19T02:00:00Z", author: "bot:axe-os", message: "v2" },
          { version: "v1-12345678", at: "2026-12-18T02:00:00Z", author: "bot:axe-os", message: "v1" },
        ],
      },
    );

    const paneId = await openDocPane(workspace, "tools/worker.py");
    const docRoot = await screen.findByTestId(`doc-preset-${paneId}`);
    await waitFor(() => {
      expect(docRoot.querySelector("code")?.textContent).toBe(SYNTHETIC_PYTHON);
    });

    // Click v1 in history list.
    const v1Btn = docRoot.querySelector<HTMLButtonElement>('button[title="v1-12345678"]')!;
    expect(v1Btn).toBeTruthy();
    fireEvent.click(v1Btn);

    await waitFor(() => {
      expect(docRoot.querySelector("code")?.textContent).toBe(SYNTHETIC_PYTHON_V1);
    });
    expect(docRoot.textContent).toContain("An older version");

    // Return to current version.
    fireEvent.click(screen.getByRole("button", { name: "Current version" }));
    await waitFor(() => {
      expect(docRoot.querySelector("code")?.textContent).toBe(SYNTHETIC_PYTHON);
    });
  });
});
