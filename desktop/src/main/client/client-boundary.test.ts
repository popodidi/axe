/**
 * The three-part boundary (axe-desktop-app.md §3.2), checked on the source
 * as well as by eslint: `main/client` imports nothing from `main/server`,
 * `main/node` or `main/supervisor`, `main/server` and `main/node` import
 * neither each other nor the client, and the renderer imports neither Main,
 * the preload, Electron nor Node.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { describe, expect, it } from "vitest";

const src = resolve(import.meta.dirname, "../..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
const imports = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(/(?:import|export)[^"']*?from\s+["']([^"']+)["']|import\(["']([^"']+)["']\)/g)].map((m) => m[1] ?? m[2]);
const target = (file: string, spec: string) => (spec.startsWith(".") ? relative(src, resolve(dirname(file), spec)) : spec);

describe("layer boundaries", () => {
  it("main/client never imports main/server, main/node or main/supervisor", () => {
    for (const f of files(join(src, "main/client")))
      for (const spec of imports(f)) expect(target(f, spec), `${relative(src, f)} imports ${spec}`).not.toMatch(/^main\/(server|node|supervisor)(\/|$)/);
  });

  it("main/server and main/node never import each other or the client (main/profile coordinates them)", () => {
    for (const [dir, other] of [
      ["main/server", "node"],
      ["main/node", "server"],
    ] as const)
      for (const f of files(join(src, dir)))
        for (const spec of imports(f)) expect(target(f, spec), `${relative(src, f)} imports ${spec}`).not.toMatch(new RegExp(`^main/(${other}|client)(/|$)`));
  });

  it("the renderer reaches Main only through window.axe", () => {
    for (const f of files(join(src, "renderer")))
      for (const spec of imports(f)) {
        const t = target(f, spec);
        expect(t, `${relative(src, f)} imports ${spec}`).not.toMatch(/^(main|preload)(\/|$)|^electron$|^node:|^ws$/);
      }
  });
});
