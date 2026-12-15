/** SemVer precedence as release ordering needs it (semver.org §11). */
import { describe, expect, it } from "vitest";
import { compareVersions, parseSemver } from "./semver";

describe("semver", () => {
  it("orders releases, pre-releases and edge builds", () => {
    const sorted = [
      "0.11.0",
      "0.12.0-alpha",
      "0.12.0-alpha.1",
      "0.12.0-beta",
      "0.12.0-edge.7.ab12cd3",
      "0.12.0-edge.12.0f00ba4",
      "0.12.0-edge.12.g1234567",
      "0.12.0-rc.1",
      "0.12.0",
      "0.12.1",
      "1.0.0",
    ];
    for (let i = 0; i < sorted.length; i++)
      for (let j = 0; j < sorted.length; j++) expect(Math.sign(compareVersions(sorted[i]!, sorted[j]!)), `${sorted[i]} vs ${sorted[j]}`).toBe(Math.sign(i - j));
  });

  it("takes a leading v and ignores build metadata; refuses what is not SemVer", () => {
    expect(parseSemver("v0.12.0+abc")).toEqual({ major: 0, minor: 12, patch: 0, pre: [] });
    expect(compareVersions("0.12.0+a", "0.12.0+b")).toBe(0);
    for (const bad of ["0.12", "01.2.3", "0.12.0-edge.01", "0.12.0-", "edge", "0.12.0-ed ge"]) expect(parseSemver(bad), bad).toBeNull();
    expect(compareVersions("junk", "0.0.1")).toBeLessThan(0);
  });
});
