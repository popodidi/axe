import { describe, expect, it } from "vitest";
import { hide, hiddenCount, hiddenParts, hiddenText, nameRule } from "./hide";

const seen = (t: string, names: string[] = []) => hiddenText(hide(t, nameRule(names)));

describe("hide", () => {
  it.each([
    ["at /Users/jo/Library/Application Support/Axe/x.js (hub-client.ts:212)", "at [path hidden] (hub-client.ts:212)"],
    ["ENOENT: no such file, open '/Users/jo/My Plan/a b.md'", "ENOENT: no such file, open '[path hidden]'"],
    ["read ~/work/secret-app failed", "read [path hidden] failed"],
    ["C:\\Users\\jo\\x.txt is gone", "[path hidden] is gone"],
    ["in crates/acme/src/lib.rs", "in [path hidden]"],
    ["src/plan.md changed", "[path hidden] changed"],
    ["GET https://axe.corp.example/api?x=1 failed", "GET [address hidden] failed"],
    ["connect ECONNREFUSED 10.0.0.4:7777", "connect ECONNREFUSED [address hidden]"],
    ["connect ECONNREFUSED ::1:7777", "connect ECONNREFUSED [address hidden]"],
    ["server axe.corp.internal:80 is gone", "server [address hidden] is gone"],
    ["mail jo@example.org", "mail [address hidden]"],
    ["Authorization: Bearer abc.def-ghi", "Authorization: [key hidden] [key hidden]"],
    ["token=hunter2 rest", "token=[key hidden] rest"],
    ['{"api_key": "hunter2"}', '{"api_key": "[key hidden]"}'],
    ["used sk-ant-api03-xyzxyz", "used [key hidden]"],
    ["axe_k_0123abcd and ghp_0123456789", "[key hidden] and [key hidden]"],
    ["id 0f3a9c1be2d4475680aa11bb22cc33dd", "id [key hidden]"],
    ["open /Users/ann/My Secret Plan.txt", "open [path hidden]"],
    ["open /Users/ann/Plan (secret merger).txt", "open [path hidden]"],
    ['{"password":"ab cd ef"}', '{"password":"[key hidden]"}'],
    ['secret = "correct horse battery"', 'secret = "[key hidden]"'],
    ["cookie: a=b; session=qwerty\nnext", "cookie: [key hidden]\nnext"],
    ["AXE_KEY=abcdef pwd=abc", "AXE_KEY=[key hidden] pwd=[key hidden]"],
    ["used wJalrXUtnFEMI/K7MDENGbPxRfiCYEXAMPLEKEY1 twice", "used [key hidden] twice"],
    ["git.acme.tw and example.de", "[address hidden] and [address hidden]"],
    ["-----BEGIN KEY-----\nabc\n-----END KEY-----\nok", "[key hidden]\nok"],
  ])("%s", (text, want) => {
    expect(seen(text)).toBe(want);
  });

  it("hides known names as whole words, in any case", () => {
    expect(seen("chat Payroll plan with Cos and cosmic", ["payroll plan", "cos"])).toBe("chat [name hidden] with [name hidden] and cosmic");
    expect(seen("a server error in the chat", ["server", "chat", "a", ""])).toBe("a server error in the chat");
    expect(seen("a.b (c) *", ["a.b (c)"])).toBe("[name hidden] *");
  });

  it("leaves what says what went wrong", () => {
    const text = "stream closed: resume failed after 41 s at 12:30:05, HTTP 502 in v0.18.0 (hub-client.ts:212), and/or retry 3 of 5";
    expect(seen(text, ["jo"])).toBe(text);
    expect(hiddenCount([text])).toBe(0);
    const some = hide("read /a/b.md as jo@example.org");
    expect(hiddenParts(hiddenText(some))).toEqual(some);
    expect(hiddenCount([hiddenText(some), "x"])).toBe(2);
  });

  it("is quick on long text", () => {
    const before = performance.now();
    for (const t of ["a/".repeat(20_000), "a.".repeat(20_000), "x1".repeat(20_000), "/ a".repeat(10_000), "::".repeat(20_000), "a b ".repeat(10_000)]) hide(t.slice(0, 10_000));
    expect(performance.now() - before).toBeLessThan(2000);
  });
});
