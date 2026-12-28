/** The window's security settings and the frame check, as configured. */
import { describe, expect, it } from "vitest";
import viteConfig from "../../electron.vite.config";
import { htmlFrameUrl } from "../shared/ipc";
import { WEB_PREFERENCES, allowedExternal, csp, htmlFrameNonce, isAppUrl, validSender } from "./security";

describe("security boundary", () => {
  it("sandboxes the renderer", () => {
    expect(WEB_PREFERENCES).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false });
  });

  it("has a CSP without eval or remote scripts", () => {
    const c = csp();
    expect(c).toContain("default-src 'self'");
    expect(c).toContain("script-src 'self';");
    expect(c).not.toContain("unsafe-eval");
    expect(c).toContain("object-src 'none'");
    expect(c).toMatch(/img-src [^;]*axe-blob:/);
    expect(csp("http://localhost:5173/")).toContain("script-src 'self' http://localhost:5173");
  });

  it("frames only the page Main serves for stored HTML", () => {
    const nonce = "0123456789abcdef0123456789abcdef";
    expect(csp()).toContain("frame-src axe-html:;");
    expect(htmlFrameNonce(htmlFrameUrl(nonce))).toBe(nonce);
    for (const url of ["https://a.example/?n=" + nonce, `axe-html://other/?n=${nonce}`, `axe-html://frame/x?n=${nonce}`, "axe-html://frame/?n='", `axe-html://frame/?n=${nonce}'`, "about:blank"])
      expect(htmlFrameNonce(url)).toBeNull();
    // Main reads nothing from the frame.
    expect(validSender({ url: htmlFrameUrl(nonce), parent: {} }, { rendererFile: "/app/out/renderer/index.html" })).toBe(false);
  });

  it("never inlines a font the CSP's font-src would refuse", () => {
    // font-src is 'self' only: KaTeX's fonts must ship as files, not data: URIs.
    expect(csp()).toMatch(/font-src 'self'(;|$)/);
    const inline = (viteConfig as { renderer?: { build?: { assetsInlineLimit?: unknown } } }).renderer?.build?.assetsInlineLimit;
    expect(typeof inline).toBe("function");
    const limit = inline as (file: string, content: Buffer) => boolean | undefined;
    for (const font of ["KaTeX_Size3-Regular.woff2", "KaTeX_Main-Regular.woff", "KaTeX_Math-Italic.ttf"]) {
      expect(limit(font, Buffer.alloc(100))).toBe(false);
    }
    expect(limit("icon.svg", Buffer.alloc(100))).toBeUndefined();
  });

  it("recognizes only the app's renderer", () => {
    const app = { rendererFile: "/app/out/renderer/index.html" };
    expect(isAppUrl("file:///app/out/renderer/index.html", app)).toBe(true);
    expect(isAppUrl("file:///app/out/renderer/index.html#x", app)).toBe(true);
    expect(isAppUrl("file:///app/out/other.html", app)).toBe(false);
    expect(isAppUrl("https://evil.example/", app)).toBe(false);
    const dev = { ...app, devServer: "http://localhost:5173" };
    expect(isAppUrl("http://localhost:5173/index.html", dev)).toBe(true);
    expect(isAppUrl("http://localhost:5174/", dev)).toBe(false);
    expect(validSender({ url: "file:///app/out/renderer/index.html", parent: {} }, app)).toBe(false);
  });

  it("allows external links by scheme and the active server", () => {
    expect(allowedExternal("https://example.com/", "http://127.0.0.1:8790")).toBe(true);
    expect(allowedExternal("http://localhost:8790/x", "http://127.0.0.1:8790")).toBe(true);
    expect(allowedExternal("http://axe.hlab/tasks/1", "http://axe.hlab")).toBe(true);
    expect(allowedExternal("http://evil.hlab/", "http://axe.hlab")).toBe(false);
    expect(allowedExternal("http://127.0.0.1:8790/", "https://remote.example")).toBe(false);
    expect(allowedExternal("ftp://example.com/", "http://127.0.0.1:8790")).toBe(false);
  });
});
