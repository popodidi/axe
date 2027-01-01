/**
 * The models of `crates/axe-model`, compiled to WebAssembly, for a test in
 * TypeScript: the same Link, Retry and Chat models the server is checked
 * with, and a model of an app on top (`app.rs`). Built with `rustc` when the
 * sources change (the crate has no dependencies), and kept under
 * node_modules/.cache.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** This checkout: the tests run somewhere in it. */
function repo(at = process.cwd()): string {
  if (existsSync(join(at, "crates/axe-model/src/lib.rs"))) return at;
  if (dirname(at) === at) throw new Error("run this inside an axe checkout");
  return repo(dirname(at));
}
const REPO = repo();
const SOURCES = join(REPO, "crates/axe-model/src");
const CACHE = join(REPO, "node_modules/.cache/axe-model");
const TARGET = "wasm32-unknown-unknown";

function built(): string {
  const hash = createHash("sha256");
  const files = readdirSync(SOURCES, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".rs"));
  for (const f of files.sort()) hash.update(f).update(readFileSync(join(SOURCES, f)));
  const file = join(CACHE, `${hash.digest("hex").slice(0, 16)}.wasm`);
  if (existsSync(file)) return file;
  mkdirSync(CACHE, { recursive: true });
  // Another run may build them too.
  const dir = mkdtempSync(join(CACHE, "build-"));
  const part = join(dir, "axe_model.wasm");
  const args = ["--edition", "2021", "--crate-name", "axe_model", "--crate-type", "cdylib", "--target", TARGET, "-O", "-C", "strip=debuginfo", "-o", part, join(SOURCES, "lib.rs")];
  try {
    execFileSync("rustc", args, { cwd: REPO, stdio: ["ignore", "inherit", "pipe"], encoding: "utf8" });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`The models do not build (they need \`rustup target add ${TARGET}\`):\n${(e as { stderr?: string }).stderr ?? String(e)}`);
  }
  // Not the one another run has just put there, and reads.
  for (const old of readdirSync(CACHE)) if (old.endsWith(".wasm") && old !== basename(file)) rmSync(join(CACHE, old), { force: true });
  renameSync(part, file);
  rmSync(dir, { recursive: true, force: true });
  return file;
}

type Exports = {
  memory: WebAssembly.Memory;
  room(n: number): number;
  ask(at: number, n: number): number;
  length(): number;
  last(): number;
};

let compiled: WebAssembly.Module | undefined;

/** A fault of the model's own: it answers nothing more. */
export class ModelStopped extends Error {}

export class Model {
  private readonly wasm = new WebAssembly.Instance((compiled ??= new WebAssembly.Module(readFileSync(built())))).exports as unknown as Exports;

  /** The answer to `question`; an Error with why, when a rule does not hold. */
  ask<T>(question: Record<string, unknown>): T {
    const text = new TextEncoder().encode(JSON.stringify(question));
    const at = this.wasm.room(text.length);
    new Uint8Array(this.wasm.memory.buffer, at, text.length).set(text);
    let answer: number;
    try {
      answer = this.wasm.ask(at, text.length);
    } catch {
      throw new ModelStopped(this.read(this.wasm.last()));
    }
    const r = JSON.parse(this.read(answer)) as { ok: T } | { why: string };
    if ("why" in r) throw new Error(r.why);
    return r.ok;
  }

  private read(at: number) {
    return new TextDecoder().decode(new Uint8Array(this.wasm.memory.buffer, at, this.wasm.length()));
  }
}
