import { describe, expect, it } from "vitest";
import { codeLanguage, codeLanguageLabel, docKind } from "@axe-os/client-core";
import { HIGHLIGHT_CHARS, highlightLines } from "./doc-render";

describe("@axe-os/ui doc-render", () => {
  it("maps extensions, basenames, and MIME types to languages and human-readable labels", () => {
    expect(codeLanguage("src/panel.py")).toBe("python");
    expect(codeLanguageLabel("src/panel.py")).toBe("Python");
    expect(codeLanguage("src/app.tsx")).toBe("typescript");
    expect(codeLanguageLabel("src/app.tsx")).toBe("TSX");
    expect(codeLanguage("Cargo.toml")).toBe("ini");
    expect(codeLanguageLabel("Cargo.toml")).toBe("TOML");
    expect(codeLanguage("config/deploy.yml")).toBe("yaml");
    expect(codeLanguageLabel("config/deploy.yml")).toBe("YAML");
    expect(codeLanguage("scripts/run.sh")).toBe("bash");
    expect(codeLanguageLabel("scripts/run.sh")).toBe("Shell");
    expect(codeLanguage("Makefile")).toBe("makefile");
    expect(codeLanguageLabel("Makefile")).toBe("Makefile");
    expect(codeLanguage("index.html")).toBe("xml");
    expect(codeLanguageLabel("index.html")).toBe("HTML");
    expect(codeLanguage("noext", "text/x-python")).toBe("python");
    expect(codeLanguageLabel("noext", "text/x-python")).toBe("Python");
    expect(codeLanguage("notes/unknown.txt")).toBe("");
    expect(codeLanguageLabel("notes/unknown.txt")).toBe("Plain text");
  });

  it("classifies markdown, source code, html, and unknown plain text", () => {
    expect(docKind("docs/guide.md", "# Title\n")).toBe("markdown");
    expect(docKind("src/worker.py", "def run():\n    return 1\n")).toBe("code");
    expect(docKind("src/page.html", "<script>alert(1)</script>")).toBe("html");
    expect(docKind("notes/raw.log", "plain\tline\n")).toBe("text");
    expect(docKind("notes/noext", "plain text")).toBe("text");
  });

  it("preserves tabs, blank lines, CRLF, and Unicode while highlighting", () => {
    const src = "def _helper(*args, **kwargs):\r\n\t# café — 日本語\r\n\r\n\treturn `raw`\r\n";
    const lines = highlightLines(src, "python");
    expect(lines).toHaveLength(4);
    expect(lines[0]?.map((t) => t.text).join("")).toBe("def _helper(*args, **kwargs):");
    expect(lines[1]?.map((t) => t.text).join("")).toBe("\t# café — 日本語");
    expect(lines[2]).toEqual([]);
    expect(lines[3]?.map((t) => t.text).join("")).toBe("\treturn `raw`");
  });

  it("bypasses syntax highlighting above HIGHLIGHT_CHARS to keep large files bounded", () => {
    const line = "def synthetic_fn(value):\n    return value + 1\n";
    const repeats = Math.ceil((HIGHLIGHT_CHARS + 1024) / line.length);
    const large = line.repeat(repeats);
    expect(large.length).toBeGreaterThan(HIGHLIGHT_CHARS);

    const lines = highlightLines(large, "python");
    expect(lines.length).toBe(repeats * 2);
    expect(lines.every((l) => l.every((t) => t.className === undefined))).toBe(true);
  });
});
