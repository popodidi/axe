import { describe, expect, it } from "vitest";
import { isBlobOrigin, parseAppLink, type LinkOrigin } from "./app-link";

declare const URL: new (url: string) => ReturnType<LinkOrigin["parseUrl"]>;
const parseUrl = (url: string) => new URL(url);
const SERVER = "https://axe.example.com";
const SHA = "ab".repeat(32);
const read = (target: string) =>
  parseAppLink(target, { parseUrl, serverHost: "axe.example.com", isBlobHost: (u) => isBlobOrigin(u, SERVER, parseUrl) });

describe("parseAppLink", () => {
  it.each([
    ["task:42", "axe.task", { taskId: 42 }],
    ["/tasks/42", "axe.task", { taskId: 42 }],
    [`${SERVER}/tasks/42?tab=runs`, "axe.task", { taskId: 42 }],
    ["service:payments", "axe.service", { name: "payments" }],
    ["/services/payments", "axe.service", { name: "payments" }],
    [`${SERVER}/services/my%20svc`, "axe.service", { name: "my svc" }],
    ["routine:9", "axe.routine", { routineId: 9 }],
    ["/routines/9", "axe.routine", { routineId: 9 }],
    [`${SERVER}/routines/9`, "axe.routine", { routineId: 9 }],
    ["doc:plans/launch.md", "axe.doc", { path: "plans/launch.md" }],
    [`${SERVER}/d/plans/launch%20day.md?version=abc`, "axe.doc", { path: "plans/launch day.md", version: "abc" }],
    ["run:bot/7", "axe.run", { source: "bot", runId: 7 }],
    [`blob:${SHA}`, "axe.blob", { sha256: SHA }],
    [`https://b.axe.example.com/b/${SHA}/shot.png`, "axe.blob", { sha256: SHA, name: "shot.png" }],
    ["chat:3?thread=9", "axe.chat", { chatId: 3, threadId: 9 }],
  ])("%s opens %s", (target, widgetId, bindings) => {
    expect(read(target)).toEqual({ kind: "preset", widgetId, bindings });
  });

  it("leaves another host's address to the browser", () => {
    for (const url of ["https://example.org/tasks/42", `https://b.axe.example.com.example.org/b/${SHA}`, "https://b.axe.example.com/tasks/42"])
      expect(read(url)).toEqual({ kind: "external", url });
  });

  it.each(["javascript:alert(1)", "file:///etc/hosts", "data:text/html,x"])("refuses %s", (target) => {
    expect(read(target)).toEqual({ kind: "denied", reason: "unsafe_protocol" });
  });

  it.each(["", "task:0", "blob:12", "/settings"])("has nothing to open for %j", (target) => {
    expect(read(target)).toEqual({ kind: "denied", reason: "invalid_target" });
  });
});

it("knows the server's host for files by scheme, name and port", () => {
  const at = (url: string, server = SERVER) => isBlobOrigin(url, server, parseUrl);
  expect(at("https://b.axe.example.com/b/x")).toBe(true);
  expect(at("https://b-axe.example.com/b/x")).toBe(true);
  for (const url of ["http://b.axe.example.com/", "https://b.axe.example.com:8443/", "https://me:pw@b.axe.example.com/", "https://c.axe.example.com/", "nothing"])
    expect(at(url)).toBe(false);
  expect(at("http://b.10.0.0.2/", "http://10.0.0.2")).toBe(false);
});
