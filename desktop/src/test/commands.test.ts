/**
 * The one list of commands (shared/commands.ts) against the window itself:
 * every control of every component names a command, and every command is an rc
 * entry that exists or a written reason why it is the owner's. A new button
 * without either fails here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import "../shared/app-rc";
import "../shared/chat-rc";
import "../shared/companion-rc";
import "../shared/settings-rc";
import "../shared/workspace-rc";
import { CLICK, commandList, commandOf, FILE_COMMANDS } from "../shared/commands";
import { ownerOnly, RC_OWNER_ONLY, rcEntries } from "../shared/rc";
import { SHORTCUTS } from "../shared/shortcuts";
import { isRunnable } from "../renderer/commands";
import { cmdkCommandItems } from "../renderer/components/cmdk";

const ROOT = join(import.meta.dirname, "../renderer");

/** What makes an element a control: the owner's hand on it does something. */
const HANDLER = /^on(Click|DoubleClick|Change|CheckedChange|ValueChange|Select|Submit|Pick|Confirm|KeyDown|PointerDown|MouseDown)$/;
/** Elements that pass `data-command` on to the page, so `ui.click` finds them. */
const FORWARDS = /^([a-z][a-zA-Z0-9]*|Button|BarButton|Input|Search|Tabs)$/;

/** Parts that draw what another component hands them: the command is on the component that uses them. */
const PARTS = new Set(["components/settings-parts.tsx", "components/title-bar.tsx"]);

type Found = { file: string; line: number; tag: string; command: string | null };

function controlsIn(file: string, text: string): Found[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Found[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const attrs = new Map(node.attributes.properties.filter(ts.isJsxAttribute).map((a) => [a.name.getText(), a.initializer?.getText().replace(/^["{]+|["}]+$/g, "") ?? ""]));
      const tag = node.tagName.getText();
      const acts = [...attrs.keys()].some((k) => HANDLER.test(k)) || (tag === "ActionMenu" && attrs.has("items"));
      if (acts) out.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, tag, command: attrs.get("data-command") ?? attrs.get("command") ?? null });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [join(dir, e.name)] : []));

const all = files(ROOT).map((path) => ({ path: relative(ROOT, path), text: readFileSync(path, "utf8") }));
const controls = all.filter(({ path }) => !(path in FILE_COMMANDS) && !PARTS.has(path)).flatMap(({ path, text }) => controlsIn(path, text));
const at = (c: Found) => `${c.file}:${c.line} <${c.tag}>`;

describe("the shared command list", () => {
  it("names every control in the window", () => {
    expect(controls.length).toBeGreaterThan(200);
    expect(controls.filter((c) => !c.command).map(at)).toEqual([]);
    expect(controls.filter((c) => c.command && !commandOf(c.command)).map((c) => `${at(c)} ${c.command}`)).toEqual([]);
  });

  it("notices a button that names none", () => {
    expect(controlsIn("new.tsx", 'const x = <div><button onClick={go}>Go</button><p>text</p><Button data-command="pane.close" onClick={go} /></div>')).toEqual([
      { file: "new.tsx", line: 1, tag: "button", command: null },
      { file: "new.tsx", line: 1, tag: "Button", command: "pane.close" },
    ]);
  });

  it("does each command over remote control, or says why it is the owner's", () => {
    const entries = new Set(rcEntries().map((e) => e.name));
    for (const [id, c] of commandList()) {
      if (c.rc) {
        expect(c.rc.length, id).toBeGreaterThan(0);
        expect(c.rc.filter((name) => !entries.has(name)), id).toEqual([]);
        expect(c.area, id).not.toBe("You only");
      } else {
        expect(c.owner.trim().length, id).toBeGreaterThan(5);
        expect(c.area, id).toBe("You only");
      }
    }
  });

  it("covers every reason remote control refuses for", () => {
    // An entry's reason may go on to say why ("closing the window, which is …").
    const reasons = commandList().flatMap(([, c]) => (c.owner ? [c.owner] : []));
    expect(RC_OWNER_ONLY.map((o) => o.what).filter((w) => !reasons.some((r) => r === w || r.startsWith(`${w},`) || r.startsWith(`${w}:`)))).toEqual([]);
  });

  it("reaches every entry that changes something from a command", () => {
    const used = new Set(commandList().flatMap(([, c]) => c.rc ?? []));
    // For bots only: there is no button for these.
    const own = new Set(["ui.toast", "ui.highlight", "workspace.batch", "workspace.screenshot"]);
    const left = rcEntries().filter((e) => e.kind !== "read" && !used.has(e.name) && !own.has(e.name) && !/^settings\.(rules|notifications)\./.test(e.name));
    expect(left.map((e) => e.name)).toEqual([]);
  });

  it("clicks only elements that carry the command into the page", () => {
    const clicked = controls.filter((c) => c.command && commandOf(c.command)?.rc?.includes(CLICK));
    expect(clicked.length).toBeGreaterThan(20);
    expect(clicked.filter((c) => !FORWARDS.test(c.tag)).map(at)).toEqual([]);
  });

  it("has every shortcut and every item of the app menu", async () => {
    const list = commandList().map(([, c]) => c);
    expect(Object.keys(SHORTCUTS).filter((k) => !list.some((c) => c.keys === k))).toEqual([]);
    const menu = readFileSync(join(ROOT, "../main/app-menu.ts"), "utf8");
    const ids = [...menu.matchAll(/^\s*id: "([a-z-]+)",$|\{ id: "([a-z-]+)", label/gm)].map((m) => m[1] ?? m[2]).filter((id) => !["app", "file", "help"].includes(id));
    expect(ids.length).toBeGreaterThanOrEqual(6);
    expect(ids.filter((id) => !list.some((c) => c.menu === id))).toEqual([]);
  });

  it("names no file that is gone", () => {
    const paths = new Set(all.map((f) => f.path));
    expect(Object.keys(FILE_COMMANDS).filter((f) => !paths.has(f))).toEqual([]);
  });

  it("uses no name in ⌘K that ⌘K cannot run", () => {
    const listed = commandList().filter(([, c]) => c.words);
    // Its own row: it needs something to send to.
    expect(listed.filter(([id]) => !isRunnable(id) && id !== "report.problem").map(([id]) => id)).toEqual([]);
  });

  it("never declares an entry for what is the owner's", () => {
    expect(rcEntries().filter((e) => ownerOnly(e.name)).map((e) => e.name)).toEqual([]);
  });
});

describe("commands in ⌘K", () => {
  const ids = (q: string, off?: (id: string) => boolean) => {
    const r = cmdkCommandItems(q, [{ name: "Morning review" }], off);
    return { first: r.first.map((i) => i.command + (i.layout ? `:${i.layout}` : "")), last: r.last.map((i) => i.command) };
  };

  it("finds a command by its words and a layout by its name", () => {
    expect(ids("undo").first).toEqual(["canvas.undo"]);
    for (const q of ["layout", "layouts"]) expect(ids(q).first).toEqual(["layouts.show"]);
    expect(ids("morning").first).toEqual(["layouts.open:Morning review"]);
    expect(ids("theme").first).toEqual(["theme.toggle"]);
  });

  it("stays out of the way of a chat's name, and offers nothing it cannot do", () => {
    expect(ids("chat").first).toEqual([]);
    expect(ids("chat").last).toContain("chat.visibility");
    expect(ids("un")).toEqual({ first: [], last: [] });
    expect(ids("undo", (id) => id === "canvas.undo").first).toEqual([]);
  });
});
