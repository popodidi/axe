import { resolve } from "node:path";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, test } from "vitest";
import { platformFree } from "./platform-free.mjs";

const root = resolve(import.meta.dirname, "../../..");
/** How often the shared packages' lint complains about `code` as file `file`. */
function lint(code: string, file = "packages/client-core/src/x.ts") {
  return new Linter({ cwd: root }).verify(
    code,
    [{ files: ["**/*.ts"], languageOptions: { parser: tseslint.parser as Linter.Parser } }, platformFree as unknown as Linter.Config],
    { filename: resolve(root, file) },
  ).length;
}

describe("a shared package may not use", () => {
  test.each([
    ["Electron", 'import { app } from "electron"; app.quit();'],
    ["Next", 'import Link from "next/link"; export { Link };'],
    ["React Native", 'export { View } from "react-native";'],
    ["Node, by prefix", 'import { readFileSync } from "node:fs"; readFileSync("x");'],
    ["Node, by name", 'import fs = require("fs"); fs.readFileSync("x");'],
    ["a type of a platform", 'import type { WebContents } from "electron"; export type W = WebContents;'],
    ["an inline type of a platform", 'export type W = import("electron").WebContents;'],
    ["a lazy import", 'export const f = () => import("node:fs");'],
    ["an import it cannot read", "export const f = (m: string) => import(m);"],
    ["require", 'export const fs = require("fs");'],
    ["a client's own files", 'export * from "../../../desktop/src/shared/ipc";'],
    ["a client's own files, hidden", 'export * from "./../../../desktop/src/shared/ipc";'],
    ["window", "export const w = window.innerWidth;"],
    ["window through globalThis", "export const w = globalThis.window;"],
    ["document", 'document.title = "x";'],
    ["localStorage", 'localStorage.getItem("x");'],
    ["a DOM type", "export type E = HTMLElement;"],
    ["process", "export const e = process.env.X;"],
    ["Buffer", 'Buffer.from("x");'],
    ["import.meta", "export const u = import.meta.url;"],
    ["a comment that switches the check off", "/* eslint-disable */\nexport const w = window.innerWidth;"],
  ])("%s", (_name, code) => {
    expect(lint(code)).toBeGreaterThan(0);
    expect(lint(code, "packages/data-hub/src/x.ts")).toBeGreaterThan(0);
    expect(lint(code, "packages/tokens/src/x.ts")).toBeGreaterThan(0);
  });
});

describe("a shared package may use", () => {
  test.each([
    ["its own files", 'export * from "./frames";'],
    ["the wire types", 'import type { Chat } from "@axe-os/api-types"; export type C = Chat;'],
    ["the data views", 'import type { ViewSpec } from "@axe-os/data-hub"; export type V = ViewSpec;'],
    ["the language", "export const m = new Map<string, Promise<Partial<Record<string, number>>>>(); JSON.parse('1');"],
    ["timers and aborts", "const c = new AbortController(); export const t: ReturnType<typeof setTimeout> = setTimeout(() => c.abort(), 1); clearTimeout(t);"],
  ])("%s", (_name, code) => expect(lint(code)).toBe(0));

  test("anything in its tests", () => expect(lint('import "node:fs"; window.x;', "packages/client-core/src/x.test.ts")).toBe(0));
});
