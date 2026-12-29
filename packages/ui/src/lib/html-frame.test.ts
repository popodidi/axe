// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { frameCsp } from "@axe-os/client-core";
import { frameShell, prepareHtml } from "./html-frame";

const NONCE = "0123456789abcdef0123456789abcdef";
const parse = (html: string, opts: Parameters<typeof prepareHtml>[1] = {}) => {
  const { doc, entries } = prepareHtml(html, { nonce: NONCE, ...opts });
  return { d: new DOMParser().parseFromString(doc, "text/html"), entries };
};
const sections = (n: number) => Array.from({ length: n }, (_, i) => `<h2>Part ${i + 1}</h2>`).join("");

describe("prepareHtml", () => {
  it("drops everything that runs, loads a page or leaves", () => {
    const { d } = parse(`<html onclick="x()"><head><base href="https://a.example/"><meta http-equiv="refresh" content="0;url=https://a.example">
      <script>x()</script><script src="https://a.example/x.js"></script></head><body onload="x()"><noscript>n</noscript>
      <iframe src="https://a.example"></iframe><object data="x"></object><embed src="x"><svg onload="x()"></svg>
      <a id="js" href=" JavaScript:x()">js</a><p>kept</p></body></html>`);
    // Only the frame's own script, base and CSP.
    expect(Array.from(d.querySelectorAll("script"), (s) => s.getAttribute("nonce"))).toEqual([NONCE]);
    expect(Array.from(d.querySelectorAll("base"), (b) => b.outerHTML)).toEqual(['<base target="_blank">']);
    expect(Array.from(d.querySelectorAll("meta[http-equiv]"), (m) => m.getAttribute("content"))).toEqual([frameCsp(NONCE)]);
    expect(d.querySelector("noscript, iframe, object, embed, [onload], [onclick], [href*=cript]")).toBeNull();
    expect(d.body.textContent).toContain("kept");
  });

  it("keeps what resolves and makes the rest inert", () => {
    const { d } = parse(`<a href="https://a.example/">out</a><a href="#in">in</a><a href="notes.html">notes</a><a href="doc:a.md">doc</a>
      <img src="chart.png" alt="chart"><img src="data:image/png;base64,xx" srcset="b.png 2x"><video poster="p.png"></video>`);
    const [out, inside, notes, doc] = d.querySelectorAll("a");
    expect(out?.getAttribute("href")).toBe("https://a.example/");
    expect(inside?.getAttribute("target")).toBe("_self");
    for (const a of [notes, doc]) expect(a?.hasAttribute("href")).toBe(false);
    expect(notes?.title).toBe("notes.html (not available here)");
    expect(d.querySelector("[data-unresolved]")?.textContent).toBe("[chart]");
    expect(d.querySelectorAll("img")).toHaveLength(1);
    expect(d.querySelector("[srcset], [poster]")).toBeNull();
  });

  it("lets an app keep the links it opens itself", () => {
    const { d } = parse(`<a href="doc:a.md">doc</a><a href="data:text/html,x">data</a><a href="#in">in</a><link rel="stylesheet" href="a.css">`, {
      opens: (href) => href.startsWith("doc:"),
    });
    expect(Array.from(d.querySelectorAll("a"), (a) => a.getAttribute("href"))).toEqual(["doc:a.md", null, "#in"]);
    expect(d.querySelector("link")?.hasAttribute("href")).toBe(false);
    // Its frame reports links and keys; the portal's does not.
    expect(d.querySelector("script")?.textContent).toContain('"link"');
    expect(parse("<p>x</p>").d.querySelector("script")?.textContent).not.toContain('"link"');
  });

  it("lists a long page's headings only when asked", () => {
    const { d, entries } = parse(`<h1>Title</h1>${sections(4)}`, { toc: true });
    expect(entries.map((e) => [e.id, e.number])).toEqual([["part-1", "1"], ["part-2", "2"], ["part-3", "3"], ["part-4", "4"]]);
    expect(d.getElementById("part-3")?.textContent).toBe("Part 3");
    expect(parse(sections(4)).entries).toEqual([]);
    expect(parse(sections(3), { toc: true }).entries).toEqual([]);
  });

  it("pins every script to one nonce", () => {
    expect(frameCsp(NONCE)).toMatch(new RegExp(`^default-src 'none';.* script-src 'nonce-${NONCE}'$`));
    expect(frameCsp(NONCE)).not.toMatch(/connect-src|frame-src|unsafe-eval/);
    expect(frameShell(NONCE).match(/<script/g)).toHaveLength(1);
    expect(prepareHtml("").doc).not.toBe(prepareHtml("").doc);
  });
});
