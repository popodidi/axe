import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Markdown from "./markdown";
describe("task context Markdown", () => {
  it("renders GFM, highlights code, and keeps external links safe", () => {
    const html = renderToStaticMarkup(
      <Markdown
        body={
          '## Plan\n\n| A | B |\n| - | - |\n| x | y |\n\n- [x] Complete\n\n```js\nconst x = "value";\n```\n\nhttps://example.com\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1))'
        }
      />,
    );
    expect(html).toContain("<h2>Plan</h2>");
    expect(html).toMatch(/<table class="[^"]+">/);
    expect(html).toMatch(/<pre class="[^"]+"><code class="hljs/);
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("hljs-keyword");
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
  });
  it("keeps a mermaid fence as sanitized code until the browser draws it", () => {
    const html = renderToStaticMarkup(
      <Markdown body={'```mermaid\nflowchart LR\n  A["<script>x</script>"] --> B\n```'} />,
    );
    expect(html).toContain('data-mermaid="pending"');
    expect(html).toContain('<code class="language-mermaid">flowchart LR');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("hljs");
  });
  it("draws each GitHub alert type as a callout, after sanitizing", () => {
    const body = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"]
      .map((t) => `> [!${t}]\n> The ${t.toLowerCase()} *body*.`)
      .join("\n\n");
    const html = renderToStaticMarkup(
      <Markdown body={`${body}\n\n> [!note]\n>\n> Lower case, own paragraph.\n\n> Plain quote.\n\n> Not [!NOTE] at the start.`} />,
    );
    for (const [type, label] of [
      ["note", "Note"],
      ["tip", "Tip"],
      ["important", "Important"],
      ["warning", "Warning"],
      ["caution", "Caution"],
    ]) {
      expect(html).toMatch(
        new RegExp(`data-callout="${type}"><p class="[^"]+"><svg aria-hidden="true"[^]*?</svg>${label}</p>\\s*<p>The ${type} <em>body</em>\\.</p>`),
      );
    }
    expect(html).toContain("<p>Lower case, own paragraph.</p>");
    expect(html.match(/data-callout=/g)).toHaveLength(6);
    expect(html.match(/\[!/g)).toHaveLength(1);
    // Other blockquotes stay blockquotes.
    expect(html).toContain("<blockquote>\n<p>Plain quote.</p>");
    expect(html).toContain("Not [!NOTE] at the start.");
  });
  it("marks inline, block and fenced math for KaTeX, sanitized", () => {
    const html = renderToStaticMarkup(
      <Markdown
        body={
          "Inline $e^{i\\pi} + 1 = 0$ and $$\\sqrt{2}$$.\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n```math\n\\frac{a}{b}\n```\n\n$\\href{javascript:alert(1)}{x}$ <script>alert(1)</script>"
        }
      />,
    );
    expect(html).toContain('<span data-math="pending"><code class="language-math">e^{i\\pi} + 1 = 0</code></span>');
    expect(html).toContain('<span data-math="pending"><code class="language-math">\\sqrt{2}</code></span>');
    expect(html).toMatch(/<div data-math="pending"><pre class="[^"]+"><code class="language-math">\\int_0\^1 x\\,dx<\/code>/);
    expect(html).toMatch(/<div data-math="pending"><pre class="[^"]+"><code class="language-math">\\frac\{a\}\{b\}<\/code>/);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("hljs");
    expect(html).not.toContain('href="javascript:');
  });
  it("keeps dollar amounts in prose as text", () => {
    const lines = [
      // harvis/docs/decisions/axe-cloud-execution-plan.md
      "prices ($19 base / $0.08 vCPU-h / 73 vCPU-h incl / $0.010 GiB-h / $0.25 GiB egress, 20 Mbps gateway)",
      "| **Base $19/month**, in advance | 73 vCPU-h | floor $6.57 |",
      "Costs $19 base and $29 pro, US$5, T$2000, $5,$10, $HOME/$USER.",
      "mt 311/402 filled, 311 traded -9.43$, mm 0 traded +0.00$, exit maker 0% of $",
      "a $5k trigger, +0.14/$) needs; H2 +0.004..+0.017/$), wallet: 0.000/$ |",
      "Escaped \\$x$ stays text.",
    ];
    for (const line of lines) {
      const html = renderToStaticMarkup(<Markdown body={line} />);
      expect(html).not.toContain("data-math");
    }
    // A formula that starts with a digit uses $$.
    expect(renderToStaticMarkup(<Markdown body="$$2^n$$" />)).toContain("data-math");
  });
  it("embeds a blob by sha only as the generated element, never from doc HTML", () => {
    const sha = "ab".repeat(32);
    const html = renderToStaticMarkup(
      <Markdown
        blobBase="http://axe.test"
        body={[
          `![Clip](blob:${sha})`,
          `![upper](blob:${sha.toUpperCase()})`,
          "![short](blob:abc)",
          "![object](blob:https://evil.test/x)",
          "![remote](https://example.com/a.png)",
          `[link](blob:${sha})`,
          `<video src="/api/blobs/${sha}"></video><iframe src="https://evil.test"></iframe><img src="/api/blobs/${sha}">`,
        ].join("\n\n")}
      />,
    );
    // Both well-formed embeds become the embed (loading until the probe
    // answers in the browser); nothing else reads the blob API.
    expect(html.match(/data-blob-embed="loading"/g)).toHaveLength(2);
    expect(html).toContain(`title="${sha}">Clip</span>`);
    expect(html).not.toContain("/api/blobs/");
    // Malformed blob: sources and links are dropped; https images stay.
    expect(html).toContain('<img alt="short"/>');
    expect(html).toContain('<img alt="object"/>');
    expect(html).toContain('<img src="https://example.com/a.png" alt="remote"/>');
    expect(html).not.toContain("blob:");
    expect(html).not.toMatch(/<video|<iframe|<audio/);
  });
  it("shows a blob embed as a placeholder where no server is given", () => {
    const html = renderToStaticMarkup(<Markdown body={`![Clip](blob:${"c".repeat(64)})`} />);
    expect(html).toContain('data-blob-embed="missing"');
    expect(html).toContain("Clip (blob not available)");
  });
});
