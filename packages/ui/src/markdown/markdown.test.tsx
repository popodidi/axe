// @vitest-environment jsdom
/**
 * The shared Markdown renderer (portal and Desktop): math typeset by KaTeX,
 * callouts, Mermaid fences kept as code until a browser draws them
 * (tests/markdown.spec.ts draws them), sanitizing, and each app hook
 * (components, codeBlock, remark plugins, URL transform, allow, skipHtml).
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./markdown";
import { useLightTheme } from "./theme";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
});

describe("shared Markdown", () => {
  it("typesets inline and display math with KaTeX once it loads", async () => {
    const { container } = render(<Markdown body={"Euler: $e^{i\\pi} + 1 = 0$\n\n$$\n\\int_0^1 x\\,dx\n$$"} />);
    await waitFor(() => expect(container.querySelectorAll('[data-math="rendered"]')).toHaveLength(2));
    const [inline, display] = container.querySelectorAll('[data-math="rendered"]');
    expect(inline!.tagName).toBe("SPAN");
    expect(inline!.querySelector(".katex")).not.toBeNull();
    expect(display!.tagName).toBe("DIV");
    expect(display!.querySelector(".katex-display")).not.toBeNull();
  });

  it("keeps a drawn formula and diagram mounted when the parent re-renders", async () => {
    const body = "$x^2$\n\n```mermaid\nflowchart LR\n```";
    const { container, rerender } = render(<Markdown body={body} components={{ a: (p) => <a {...p} /> }} />);
    await waitFor(() => expect(container.querySelector('[data-math="rendered"]')).not.toBeNull());
    const formula = container.querySelector('[data-math="rendered"]');
    const diagram = container.querySelector("[data-mermaid]");
    rerender(<Markdown body={body} components={{ a: (p) => <a {...p} /> }} />);
    expect(container.querySelector('[data-math="rendered"]')).toBe(formula);
    expect(container.querySelector("[data-mermaid]")).toBe(diagram);
  });

  it("shows a formula that does not parse as code with KaTeX's error", async () => {
    const { container } = render(<Markdown body={"$\\frac{a$"} />);
    await waitFor(() => expect(container.querySelector('[data-math="error"]')).not.toBeNull());
    expect(container.querySelector('[data-math="error"] code')?.textContent).toBe("\\frac{a");
    expect(screen.getByRole("note").textContent).toContain("Math not rendered");
  });

  it("keeps a link's address as written where the page holds it re-encoded", () => {
    const { container } = render(<Markdown body={"[a](https://x.example/\u6587?q=%26) [b](https://x.example/b?q=%26) [c][d] https://x.example/\u6587\n\n[d]: https://x.example/100%"} />);
    expect([...container.querySelectorAll("a")].map((a) => a.dataset.link)).toEqual(["https://x.example/\u6587?q=%26", undefined, "https://x.example/100%", "https://x.example/\u6587"]);
  });

  it("draws a GitHub alert as a callout with its label", () => {
    const html = renderToStaticMarkup(<Markdown body={"> [!WARNING]\n> Mind the **gap**."} />);
    expect(html).toContain('data-callout="warning"');
    expect(html).toContain("Warning</p>");
    expect(html).toContain("<strong>gap</strong>");
    expect(html).not.toContain("[!WARNING]");
  });

  it("keeps a mermaid fence as its source until the diagram draws, never as a highlighted code block", () => {
    const html = renderToStaticMarkup(<Markdown body={"```mermaid\nflowchart LR\n  A --> B\n```"} />);
    expect(html).toContain('data-mermaid="pending"');
    expect(html).toContain('<code class="language-mermaid">flowchart LR');
    expect(html).not.toContain("hljs");
  });

  it("highlights code and drops raw HTML and unsafe links", () => {
    const html = renderToStaticMarkup(
      <Markdown body={'```js\nconst x = 1;\n```\n\n<script>alert(1)</script><img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))'} />,
    );
    expect(html).toContain("hljs-keyword");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });

  it("takes an app's components, code block, plugins and allowances, and keeps shared fences", () => {
    const remarkShout = () => (tree: { children: { type: string; children?: { type: string; value?: string }[] }[] }) => {
      for (const p of tree.children) for (const c of p.children ?? []) if (c.type === "text") c.value = c.value?.toUpperCase();
    };
    const html = renderToStaticMarkup(
      <Markdown
        body={"say hi [ref](task:42)\n\n```sh\nls\n```\n\n```mermaid\nflowchart LR\n```\n\n<b>raw</b>"}
        skipHtml
        remarkPlugins={[remarkShout]}
        urlTransform={(url) => url}
        allow={{ hrefProtocols: ["task"] }}
        components={{ a: ({ href, children }) => <a data-app-link={href}>{children}</a> }}
        codeBlock={({ children }) => <pre data-app-code="">{children}</pre>}
      />,
    );
    expect(html).toContain("SAY HI");
    expect(html).toContain('data-app-link="task:42"');
    expect(html.match(/data-app-code/g)).toHaveLength(1);
    expect(html).toContain('data-mermaid="pending"');
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("&lt;b&gt;");
  });

  it("drops a typed-ref link and an unlisted attribute unless the app allows them", () => {
    const refWord = () => (tree: { children: { children?: { type: string; data?: unknown }[] }[] }) => {
      const first = tree.children[0]?.children?.[0];
      if (first) first.data = { hName: "span", hProperties: { dataAxeRef: "task:42" } };
    };
    const body = "task:42 [open](task:42)";
    const plain = renderToStaticMarkup(<Markdown body={body} remarkPlugins={[refWord]} />);
    expect(plain).not.toContain("data-axe-ref");
    expect(plain).not.toContain('href="task:42"');
    const allowed = renderToStaticMarkup(
      <Markdown
        body={body}
        remarkPlugins={[refWord]}
        urlTransform={(url) => url}
        allow={{ hrefProtocols: ["task"], attributes: { span: ["dataAxeRef"] } }}
      />,
    );
    expect(allowed).toContain('data-axe-ref="task:42"');
    expect(allowed).toContain('href="task:42"');
  });

  it("keeps a canonical blob image source and no other blob URL", () => {
    const sha = "ab".repeat(32);
    const html = renderToStaticMarkup(<Markdown body={`![a](blob:${sha}) ![b](blob:https://evil.test/x)`} />);
    expect(html).toContain(`src="blob:${sha}"`);
    expect(html).not.toContain("evil.test");
  });

  it("matches allowed URL schemes in any case and still drops other schemes", () => {
    const sha = "ab".repeat(32);
    const body = [
      "[a](HTTPS://example.com/A) [b](Mailto:x@example.com) [c](TASK:42)",
      "[d](JAVASCRIPT:alert(1)) [e](JavaScript:alert(2)) [f](DATA:text/html,x)",
      `![g](BLOB:${sha}) ![h](HTTP://example.com/h.png)`,
    ].join("\n\n");
    const html = renderToStaticMarkup(
      <Markdown body={body} urlTransform={(url) => url} allow={{ hrefProtocols: ["task"] }} />,
    );
    expect(html).toContain('href="https://example.com/A"');
    expect(html).toContain('href="mailto:x@example.com"');
    expect(html).toContain('href="task:42"');
    expect(html).toContain(`src="blob:${sha}"`);
    expect(html).toContain('src="http://example.com/h.png"');
    expect(html.toLowerCase()).not.toContain("javascript:");
    expect(html.toLowerCase()).not.toContain("data:");
    expect(html.match(/<a href=/g)).toHaveLength(3);
  });

  it("follows the root element's light/dark mark", async () => {
    let seen: boolean[] = [];
    function Probe() {
      seen = [...seen, useLightTheme()];
      return null;
    }
    render(<Probe />);
    expect(seen.at(-1)).toBe(false);
    await act(async () => {
      document.documentElement.dataset.theme = "light";
    });
    await waitFor(() => expect(seen.at(-1)).toBe(true));
  });

  it("reuses the parsed tree on remount for the same cacheKey, and parses without one", () => {
    let parses = 0;
    const counting = () => () => {
      parses += 1;
    };
    const plugins = [counting];
    const body = "Cached **bold** [link](https://example.com/cached)";
    const first = render(<Markdown body={body} remarkPlugins={plugins} cacheKey="t-cache" />);
    expect(screen.getByText("bold").tagName).toBe("STRONG");
    first.unmount();
    render(<Markdown body={body} remarkPlugins={plugins} cacheKey="t-cache" />);
    expect(screen.getByRole("link", { name: "link" }).getAttribute("href")).toBe("https://example.com/cached");
    expect(parses).toBe(1);
    cleanup();
    render(<Markdown body={body} remarkPlugins={plugins} />);
    render(<Markdown body={body} remarkPlugins={plugins} />);
    expect(parses).toBe(3);
  });
});
