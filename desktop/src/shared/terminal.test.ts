import { expect, it } from "vitest";
import { bundledManifest, createDefaultRegistry } from "./canvas/presets";
import { validateSchemaObject } from "@axe-os/client-core";
import { isAppKeyInTerminal, parseTerminalCall } from "./terminal";

it("takes only the calls it knows, with only their own fields", () => {
  const size = { cols: 80, rows: 24 };
  const local = { op: "start", source: { source: "local" }, owner: false, after: null, size };
  const node = { ...local, source: { source: "node", nodeId: "build-box" }, owner: true, after: "s1" };
  expect(parseTerminalCall("pane_1", { ...local, command: "id" })).toEqual({ paneId: "pane_1", call: local });
  expect(parseTerminalCall("pane_1", node)).toEqual({ paneId: "pane_1", call: node });
  for (const bad of [
    null, "attach", {}, { op: "run" },
    { ...local, source: undefined }, { ...local, source: { source: "local", command: "id" } }, { ...local, source: { source: "node" } },
    { ...node, source: { source: "node", nodeId: "a&owner=1" } }, { ...node, source: { ...node.source, owner: true } },
    { ...local, size: { cols: 0, rows: 24 } }, { ...local, owner: undefined }, { ...local, after: 1 },
    // Owner access is for a node.
    { ...local, owner: true },
    { op: "write", to: "s", data: "text" }, { op: "write", to: "s", data: [1] }, { op: "write", data: new Uint8Array(1) },
    { op: "resize", size: { cols: 1.5, rows: 2 } }, { op: "resize", size: { cols: 5000, rows: 2 } },
    { op: "drawn", bytes: -1 }, { op: "focus", on: 1 },
  ]) expect(parseTerminalCall("pane_1", bad), JSON.stringify(bad)).toBeNull();
  for (const pane of ["", "../x", "a/b", 7, "x".repeat(65)]) expect(parseTerminalCall(pane, { op: "detach" })).toBeNull();
});

it("binds a pane to where its shell runs, never to what it runs", () => {
  const check = (v: unknown) => validateSchemaObject(bundledManifest("axe.terminal").bindingsSchema, v).length;
  expect(check({})).toBe(0);
  expect(check({ source: "local" })).toBe(0);
  expect(check({ source: "node", nodeId: "build-box" })).toBe(0);
  for (const extra of ["command", "args", "cwd", "env", "owner", "shell"]) expect(check({ source: "local", [extra]: "x" }), extra).toBe(1);
  expect(check({ source: "elsewhere" })).toBe(1);
  expect(createDefaultRegistry().get("axe.terminal")?.trustTier).toBe(1);
});

it("leaves the app its own keys, and the shell the rest", () => {
  const key = (k: string, mods = "") => ({ key: k, meta: mods.includes("M"), control: mods.includes("C"), shift: mods.includes("S"), alt: mods.includes("A") });
  for (const k of ["w", "k", "d", "t", "1", "."]) expect(isAppKeyInTerminal(key(k, "M"), true)).toBe(true);
  for (const k of ["c", "w", "r", "k", "b", "."]) expect(isAppKeyInTerminal(key(k, "C"), true)).toBe(false);
  expect(isAppKeyInTerminal(key(".", "C"), false)).toBe(true);
  expect(isAppKeyInTerminal(key("X", "CS"), false)).toBe(true);
  for (const k of ["c", "w", "r", "k", "b", "x", "1", ","]) expect(isAppKeyInTerminal(key(k, "C"), false)).toBe(false);
  expect(isAppKeyInTerminal(key("Escape"), true)).toBe(false);
});
