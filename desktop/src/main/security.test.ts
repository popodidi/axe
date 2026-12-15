/** The window's security settings and the frame check, as configured. */
import { describe, expect, it } from "vitest";
import { WEB_PREFERENCES, allowedExternal, csp, isAppUrl, validSender } from "./security";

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
