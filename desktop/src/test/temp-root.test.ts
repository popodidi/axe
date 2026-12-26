import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, test } from "vitest";
import { makeTempRoot, sweepTempRoots } from "./temp-root";

const gonePid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("the temp folder of a test run", () => {
  test("this run's tmpdir() is one", () => {
    expect(basename(tmpdir())).toMatch(/^axe-desktop-tests-/);
    expect(JSON.parse(readFileSync(join(tmpdir(), "owner.json"), "utf8"))).toMatchObject({ pid: expect.any(Number) });
  });

  test("a sweep removes only folders whose runner is proven gone", () => {
    const base = mkdtempSync(join(tmpdir(), "sweep-"));
    const dead = makeTempRoot(base, gonePid());
    mkdirSync(join(dead, "left/behind"), { recursive: true });

    const alive = makeTempRoot(base);
    const elsewhere = makeTempRoot(base, gonePid());
    writeFileSync(join(elsewhere, "owner.json"), JSON.stringify({ pid: gonePid(), scope: "another machine" }));
    const unreadable = makeTempRoot(base, gonePid());
    writeFileSync(join(unreadable, "owner.json"), "{");
    const badPid = makeTempRoot(base, -1);
    const unowned = join(base, "axe-desktop-tests-unowned");
    mkdirSync(unowned);
    const other = join(base, "axe-desktop-other");
    mkdirSync(other);
    writeFileSync(join(other, "owner.json"), readFileSync(join(dead, "owner.json")));
    const target = join(base, "target");
    mkdirSync(target);
    writeFileSync(join(target, "owner.json"), readFileSync(join(dead, "owner.json")));
    const link = join(base, "axe-desktop-tests-link");
    symlinkSync(target, link);

    sweepTempRoots(base);
    expect(existsSync(dead)).toBe(false);
    for (const kept of [alive, elsewhere, unreadable, badPid, unowned, other, link, join(target, "owner.json")]) expect(existsSync(kept), kept).toBe(true);
  });
});
